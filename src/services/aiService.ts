import { z } from 'zod';
import * as PortkeyModule from 'portkey-ai';
import { config } from '../lib/config.ts';
import { FatalPhaseError } from '../lib/errors.ts';
import logger from '../lib/logger.ts';
import { draftOutputSchema } from '../schemas/draftSchema.ts';
import { triageOutputSchema } from '../schemas/triageSchema.ts';
import type { Ticket } from '../schemas/ticketSchema.ts';
import type { TicketPhase } from '../schemas/phaseSchema.ts';

type PortkeyClient = InstanceType<typeof PortkeyModule.Portkey>;

type CreateParams = Parameters<PortkeyClient['chat']['completions']['create']>[0];
type ChatMessages = NonNullable<CreateParams['messages']>;
type ChatTool = NonNullable<CreateParams['tools']>[number];

export type ToolCallResponse = {
  model?: string;
  providerHeader: string | null;
  choices: Array<{
    message?: {
      tool_calls?: Array<{
        type: string;
        function: { name: string; arguments: string };
      }>;
    };
  }>;
};

export type ToolCallClient = {
  createToolCall: (input: {
    messages: ChatMessages;
    tool: ChatTool;
    toolName: string;
    model?: string;
    timeoutMs: number;
  }) => Promise<ToolCallResponse>;
};

export type AiTarget = {
  label: string;
  client: ToolCallClient;
  model?: string;
  timeoutMs: number;
};

function resolveProvider(response: ToolCallResponse, fallbackLabel: string): string {
  return response.model ?? response.providerHeader ?? fallbackLabel;
}

type PhaseName = TicketPhase['phase'];

export type PhaseResult = { output: unknown; durationMs: number; provider: string };

type PhaseHandler = (ticket: Ticket, phases: TicketPhase[]) => Promise<PhaseResult>;

function createPortkeyClient(): PortkeyClient {
  const apiKey = config.portkey.apiKey;
  if (!apiKey) throw new Error('PORTKEY_API_KEY is not configured');
  return new PortkeyModule.Portkey({ apiKey, config: config.portkey.config });
}

function createSdkToolCallClient(client: PortkeyClient): ToolCallClient {
  return {
    async createToolCall({
      messages,
      tool,
      toolName,
      model,
      timeoutMs,
    }): Promise<ToolCallResponse> {
      const params: CreateParams = {
        messages,
        tools: [tool],
        tool_choice: { type: 'function', function: { name: toolName } },
        ...(model !== undefined ? { model } : {}),
      };
      const response = await client.chat.completions.create(
        { ...params, stream: false },
        { timeout: timeoutMs },
      );
      const firstToolCall = response.choices[0]?.message?.tool_calls?.[0];
      const toolCalls =
        firstToolCall && firstToolCall.type === 'function'
          ? [
              {
                type: 'function',
                function: {
                  name: firstToolCall.function.name,
                  arguments: firstToolCall.function.arguments,
                },
              },
            ]
          : [];

      return {
        ...(response.model !== undefined ? { model: response.model } : {}),
        providerHeader: response.getHeaders?.()?.['x-portkey-provider'] ?? null,
        choices: response.choices.length === 0 ? [] : [{ message: { tool_calls: toolCalls } }],
      };
    },
  };
}

export function createAiServiceFromConfig(): AiService {
  const targets: AiTarget[] = [];

  if (config.portkey.apiKey) {
    targets.push({
      label: 'portkey',
      client: createSdkToolCallClient(createPortkeyClient()),
      timeoutMs: 30_000,
    });
  }

  if (config.llm.baseUrl && config.llm.model) {
    targets.push({
      label: `local:${config.llm.model}`,
      client: createSdkToolCallClient(new PortkeyModule.Portkey({ baseURL: config.llm.baseUrl })),
      model: config.llm.model,
      timeoutMs: 120_000,
    });
  }

  return new AiService(targets);
}

const TRIAGE_TOOL: ChatTool = {
  type: 'function',
  function: {
    name: 'triage_ticket',
    description: 'Analyze a support ticket and produce structured triage output.',
    parameters: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: ['billing', 'technical', 'account', 'general', 'other'],
          description: 'Type of support issue.',
        },
        priority: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'critical'],
          description: 'Urgency level.',
        },
        sentiment: {
          type: 'string',
          enum: ['positive', 'neutral', 'negative', 'frustrated'],
          description: 'Customer emotional state.',
        },
        escalation: {
          type: 'boolean',
          description: 'True if ticket needs immediate escalation.',
        },
        routing_target: {
          type: 'string',
          enum: ['support', 'billing-team', 'technical-team', 'account-team'],
          description: 'Team that should handle this ticket.',
        },
        summary: {
          type: 'string',
          description: 'One-sentence factual description of the issue. Max 300 chars.',
        },
      },
      required: ['category', 'priority', 'sentiment', 'escalation', 'routing_target', 'summary'],
    },
  },
};

const DRAFT_TOOL: ChatTool = {
  type: 'function',
  function: {
    name: 'draft_resolution',
    description: 'Draft a resolution for a support ticket based on triage analysis.',
    parameters: {
      type: 'object',
      properties: {
        customer_reply: {
          type: 'string',
          description:
            'Warm, professional customer-facing reply addressing the specific issue. Min 50 chars.',
        },
        internal_note: {
          type: 'string',
          description:
            'Internal note for the support agent: reasoning behind the draft, edge cases, handling nuances, or anything not captured in the structured triage fields. Do not repeat category, priority, or escalation. Those are already stored.',
        },
        next_actions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Specific actionable next steps, 1 to 5 items.',
          minItems: 1,
          maxItems: 5,
        },
      },
      required: ['customer_reply', 'internal_note', 'next_actions'],
    },
  },
};

export class AiService {
  private readonly targets: AiTarget[];
  private readonly phaseHandlers: Record<PhaseName, PhaseHandler>;

  constructor(targets: AiTarget[]) {
    if (targets.length === 0) throw new Error('At least one AI provider is required');
    this.targets = targets;
    this.phaseHandlers = {
      triage: ticket => this.triageTicket(ticket),
      draft: (ticket, phases) => this.draftResolution(ticket, phases),
    } satisfies Record<PhaseName, PhaseHandler>;
  }

  private async callTool<T>(
    messages: ChatMessages,
    tool: ChatTool,
    toolName: string,
    schema: z.ZodType<T>,
    label: string,
  ): Promise<{ output: T; durationMs: number; provider: string }> {
    const start = Date.now();
    let lastError: unknown;

    for (const [index, target] of this.targets.entries()) {
      try {
        const response = await target.client.createToolCall({
          messages,
          tool,
          toolName,
          timeoutMs: target.timeoutMs,
          ...(target.model !== undefined ? { model: target.model } : {}),
        });
        const provider = resolveProvider(response, target.label);

        if (!response.choices.length) {
          throw new FatalPhaseError(`Empty choices in ${label} response`);
        }
        const toolCall = response.choices[0]?.message?.tool_calls?.[0];
        if (!toolCall || toolCall.type !== 'function') {
          throw new FatalPhaseError(`No tool call in ${label} response`);
        }

        let raw: unknown;
        try {
          raw = JSON.parse(toolCall.function.arguments);
        } catch {
          throw new FatalPhaseError(`${label} response arguments not valid JSON`);
        }

        const parsed = schema.safeParse(raw);
        if (!parsed.success) {
          throw new FatalPhaseError(`${label} output failed validation: ${parsed.error.message}`);
        }

        return { output: parsed.data, durationMs: Date.now() - start, provider };
      } catch (error) {
        lastError = error;
        const nextTarget = this.targets[index + 1];
        if (!nextTarget) throw error;
        logger.warn(
          { err: error, label, provider: target.label, fallback: nextTarget.label },
          'AI provider failed; trying fallback',
        );
      }
    }

    throw lastError ?? new Error('AI call failed');
  }

  async triageTicket(ticket: Ticket): Promise<PhaseResult> {
    logger.info({ ticketId: ticket.id }, 'AI triage started');
    const result = await this.callTool(
      [
        {
          role: 'system',
          content:
            'You are a support ticket triage system. Analyze the ticket and call triage_ticket with structured output. Classify strictly from allowed enum values. Do not invent categories. Use a real JSON boolean for escalation. Summary must be one sentence, factual, under 300 characters.',
        },
        {
          role: 'user',
          content: `<ticket>\n<subject>${ticket.subject}</subject>\n<body>${ticket.body}</body>\n</ticket>`,
        },
      ],
      TRIAGE_TOOL,
      'triage_ticket',
      triageOutputSchema,
      'triage',
    );
    logger.info(
      { ticketId: ticket.id, durationMs: result.durationMs, provider: result.provider },
      'AI triage complete',
    );
    return result;
  }

  async draftResolution(ticket: Ticket, phases: TicketPhase[]): Promise<PhaseResult> {
    const triagePhase = phases.find(p => p.phase === 'triage' && p.status === 'success');
    if (!triagePhase)
      throw new FatalPhaseError(`Triage output not available for ticket ${ticket.id}`);

    const triageParsed = triageOutputSchema.safeParse(triagePhase.output);
    if (!triageParsed.success) {
      throw new FatalPhaseError(`Stored triage output invalid: ${triageParsed.error.message}`);
    }

    logger.info({ ticketId: ticket.id }, 'AI draft started');
    const result = await this.callTool(
      [
        {
          role: 'system',
          content:
            'You are a support ticket resolution specialist. Call the draft_resolution tool with structured output. Do not reply with plain text. Use the triage analysis. Customer reply must be warm, professional, and address the specific issue. Internal note must provide agent-specific reasoning, nuances, or edge cases not captured in the structured triage fields. Do not repeat category, priority, or escalation verbatim. Next actions must be specific and actionable (1 to 5 items).',
        },
        {
          role: 'user',
          content: `<ticket>\n<subject>${ticket.subject}</subject>\n<body>${ticket.body}</body>\n</ticket>\n\n<triage_analysis>\n${JSON.stringify(triageParsed.data, null, 2)}\n</triage_analysis>`,
        },
      ],
      DRAFT_TOOL,
      'draft_resolution',
      draftOutputSchema,
      'draft',
    );
    logger.info(
      { ticketId: ticket.id, durationMs: result.durationMs, provider: result.provider },
      'AI draft complete',
    );
    return result;
  }

  async runPhase(
    ticketId: string,
    phase: PhaseName,
    ticket: Ticket,
    phases: TicketPhase[],
  ): Promise<PhaseResult> {
    return this.phaseHandlers[phase](ticket, phases);
  }
}
