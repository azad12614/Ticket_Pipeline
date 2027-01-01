# Ticket Project — Dev Runbook

---

## First-time setup → smoke test

### 1. Start infrastructure

```bash
cd ~/Projects/Ticket
docker compose up -d
```

### 2. Migrate DB

```bash
npm run migrate
```

> SQS queues provisioned automatically by `localstack-setup` container on `docker compose up`.

### 3. Start server

```bash
npm run dev
```

---

## Smoke test

### 4. Submit ticket + watch live events (new terminal)

```bash
cd ~/Projects/Ticket
npm run submit "Cannot access my account" "Locked out 3 days, need password reset."
```

Interactive (prompts for subject and body):

```bash
npm run submit
```

Expected output:

```
Ticket created: 01966b3a-...
Watching events (ctrl+c to stop)...

[14:03:01] ticket_created
[14:04:01] phase_started (triage)
[14:04:03] phase_completed (triage)  {"durationMs":2100,"provider":"anthropic"}
[14:04:03] phase_started (draft)
[14:04:05] phase_completed (draft)   {"durationMs":1800,"provider":"anthropic"}
[14:04:05] ticket_completed
```

Reconnect after pipeline done → all events replayed immediately on subscribe.

### 5. Expected log flow (server terminal)

```
INFO  Server started                          { port: 3000 }
INFO  notify service listening on ticket_events
INFO  Ticket claimed — processing started     { ticketId }
INFO  Phase started                           { phase: "triage", attempt: 1 }
INFO  AI triage started                       { ticketId }
INFO  AI triage complete                      { durationMs: ~2000, provider: "anthropic" }
INFO  Phase completed                         { phase: "triage" }
INFO  Phase started                           { phase: "draft", attempt: 1 }
INFO  AI draft started                        { ticketId }
INFO  AI draft complete                       { durationMs: ~2000, provider: "anthropic" }
INFO  Phase completed                         { phase: "draft" }
INFO  Ticket completed — all phases done      { ticketId }
```

### Watch by ID (existing ticket)

```bash
npm run watch <ticketId>
```

### 7. Check result

```bash
# Full AI output (replace <id>)
curl -s http://localhost:3000/tickets/<id> | jq


# Invalid ID → 400
curl -s http://localhost:3000/tickets/0000 | jq

# Valid unknown ID → 404
curl -s http://localhost:3000/tickets/00000000-0000-7000-8000-000000000000 | jq
```

Expected response shape:

```json
{
  "phases": {
    "triage": {
      "status": "success",
      "output": { "category": "...", "priority": "...", "sentiment": "...", "escalation": false, "routing_target": "...", "summary": "..." }
    },
    "draft": {
      "status": "success",
      "output": { "customer_reply": "...", "internal_note": "...", "next_actions": ["..."] }
    }
  }
}
```

---

## Daily restart

```bash
cd ~/Projects/Ticket
docker compose up -d
npm run dev
```

---

## Full reset (nuke DB schema + queues)

```bash
cd ~/Projects/Ticket

# Wipe volumes + recreate containers
docker compose down -v
docker compose up -d

npm run migrate
npm run dev
```

---

## Run tests

```bash
cd ~/Projects/Ticket
npm test
```

---

## .env reference

```
DATABASE_URL=postgresql://ticketuser:ticketpass@localhost:5432/tickets
PORT=3000
LOG_LEVEL=info
NODE_ENV=development

AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=test
AWS_SECRET_ACCESS_KEY=test
SQS_ENDPOINT=http://localhost:4566
SQS_QUEUE_URL=http://localhost:4566/000000000000/tickets
SQS_DLQ_URL=http://localhost:4566/000000000000/tickets-dlq
DLQ_AUTO_REPLAY=false

PORTKEY_API_KEY=<your-portkey-api-key>
PORTKEY_CONFIG=<your-portkey-config-id>

# Optional local fallback (OpenAI-compatible endpoint)
LLM_BASE_URL=http://localhost:11434/v1
LLM_MODEL=llama3.2:3b
```

---

## Local Ollama fallback

Ticket tries Portkey first, then calls the local endpoint on any Portkey failure. To use local only, leave `PORTKEY_API_KEY` empty and set both `LLM_BASE_URL` and `LLM_MODEL`.

```bash
docker exec ollama ollama pull llama3.2:3b
docker exec ollama ollama list
curl -s http://localhost:11434/api/tags | jq
```


