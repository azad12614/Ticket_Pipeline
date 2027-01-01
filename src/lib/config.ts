import { z } from 'zod';

const schema = z
  .object({
    nodeEnv: z.enum(['development', 'test', 'production']).default('development'),
    port: z.coerce.number().int().positive().default(3000),
    logLevel: z.string().default('info'),
    databaseUrl: z.string().optional(),
    sqs: z.object({
      queueUrl: z.string().optional(),
      dlqUrl: z.string().optional(),
      endpoint: z.string().optional(),
      region: z.string().default('us-east-1'),
      accessKeyId: z.string().default(''),
      secretAccessKey: z.string().default(''),
    }),
    portkey: z.object({
      apiKey: z.string().optional(),
      config: z.string().optional(),
    }),
    llm: z.object({
      baseUrl: z.url().optional(),
      model: z.string().min(1).optional(),
    }),
    corsOrigin: z.string().default('*'),
    dlqAutoReplay: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    const hasLocalBaseUrl = Boolean(data.llm.baseUrl);
    const hasLocalModel = Boolean(data.llm.model);

    if (hasLocalBaseUrl !== hasLocalModel) {
      ctx.addIssue({
        code: 'custom',
        message: 'LLM_BASE_URL and LLM_MODEL must be set together',
        path: ['llm'],
      });
    }

    if (data.nodeEnv !== 'test') {
      if (!data.databaseUrl)
        ctx.addIssue({
          code: 'custom',
          message: 'DATABASE_URL is required',
          path: ['databaseUrl'],
        });
      if (!data.portkey.apiKey && !(hasLocalBaseUrl && hasLocalModel))
        ctx.addIssue({
          code: 'custom',
          message: 'PORTKEY_API_KEY or both LLM_BASE_URL and LLM_MODEL are required',
          path: ['portkey', 'apiKey'],
        });
      if (!data.sqs.queueUrl)
        ctx.addIssue({
          code: 'custom',
          message: 'SQS_QUEUE_URL is required',
          path: ['sqs', 'queueUrl'],
        });
      if (!data.sqs.dlqUrl)
        ctx.addIssue({
          code: 'custom',
          message: 'SQS_DLQ_URL is required',
          path: ['sqs', 'dlqUrl'],
        });
    }
  })
  .transform(data => ({
    ...data,
    databaseUrl: data.databaseUrl ?? '',
    portkey: { ...data.portkey, apiKey: data.portkey.apiKey ?? '' },
    llm: { baseUrl: data.llm.baseUrl ?? '', model: data.llm.model ?? '' },
    sqs: { ...data.sqs, queueUrl: data.sqs.queueUrl ?? '', dlqUrl: data.sqs.dlqUrl ?? '' },
  }));

export const config = schema.parse({
  nodeEnv: process.env['NODE_ENV'],
  port: process.env['PORT'],
  logLevel: process.env['LOG_LEVEL'],
  databaseUrl: process.env['DATABASE_URL'],
  sqs: {
    queueUrl: process.env['SQS_QUEUE_URL'],
    dlqUrl: process.env['SQS_DLQ_URL'],
    endpoint: process.env['SQS_ENDPOINT'],
    region: process.env['AWS_REGION'],
    accessKeyId: process.env['AWS_ACCESS_KEY_ID'],
    secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'],
  },
  portkey: {
    apiKey: process.env['PORTKEY_API_KEY'],
    config: process.env['PORTKEY_CONFIG'],
  },
  llm: {
    baseUrl: process.env['LLM_BASE_URL'],
    model: process.env['LLM_MODEL'],
  },
  corsOrigin: process.env['CORS_ORIGIN'],
  dlqAutoReplay: process.env['DLQ_AUTO_REPLAY'] === 'true',
});
