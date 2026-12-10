# Chargezen Concierge Webhooks Demo: Texts, Opt-Outs & Calls (Node.js + Python FastAPI)

A small receiver, in zero-dependency Node.js and in Python FastAPI, for what Chargezen actually sends your systems around Concierge conversations:

1. **Signed text-message webhooks** (Standard Webhooks, `whsec_*`): `sms.received` (a customer texted one of your numbers) and `sms.opted_out` (someone opted out of texts or WhatsApp, or asked not to be phoned, or to be phoned again). Each verified event is forwarded to a downstream CRM webhook.
2. **A "Call ended" flow's Webhook step**: after each call, a flow can POST the call's outcome, summary and taken message to your HTTPS address. This repo receives it and forwards it the same way.
3. **A calling-hours helper** your own systems can ask before they have Concierge phone someone.

Concierge Starter is **US$20/mo** with 20,000 credits (see https://chargezen.com/pricing).

## What this demo does not do (and why)

- **There is no call or voice webhook topic.** The signed webhook topics are `email.*`, `sms.received`, `sms.delivery_updated`, `sms.clicked`, `sms.opted_out` and `subscription.*`. Post-call data reaches your systems through a "Call ended" flow with a Webhook step (below), or you read calls with the Concierge MCP server (`chargezen.voice_calls.list.v1` and `chargezen.voice_calls.read.v1`).
- **Concierge phone agents can't call your own HTTP API during a call.** Their tools are Chargezen's own (orders, subscriptions, knowledge, call controls and so on); there is no custom mid-call HTTP tool.
- **`sms.received` carries no picture links.** A picture message arrives as `sms.received` once its attachments are saved, with its text only; open the conversation in Chargezen to see the pictures.

## Environment Variables (`.env.example`)

| Variable | Required | Description |
|---|---|---|
| `CHARGEZEN_WEBHOOK_SECRET` | Yes (text webhooks) | Signing secret (`whsec_<base64>`) of your webhook endpoint, shown once when you add it under Settings > API keys > Webhooks. |
| `CALL_FLOW_WEBHOOK_TOKEN` | Yes (call flow) | A long random value; the "Call ended" flow's Webhook step sends it as `Authorization: Bearer <value>`. |
| `DOWNSTREAM_CRM_WEBHOOK_URL` | No | Where verified records are forwarded (your CRM, or a Zapier or Make catch hook). Empty = receive only. |
| `CALLING_WINDOW_START_HOUR` | No | Recipient's local start hour (default `8`, 8:00 AM). |
| `CALLING_WINDOW_END_HOUR` | No | Recipient's local end hour (default `20`, 8:00 PM). |
| `PORT` | No | Port for the Node server (default `8080`). |

## 60-Second Quickstart

```bash
git clone https://github.com/Chargezen/chargezen-concierge-voice-webhooks-demo.git
cd chargezen-concierge-voice-webhooks-demo
cp .env.example .env
# Edit .env: CHARGEZEN_WEBHOOK_SECRET and CALL_FLOW_WEBHOOK_TOKEN

# Option A: zero-dependency Node.js (20.6 or newer)
npm run start:node

# Option B: Python 3.10+ with FastAPI
python3 -m venv .venv && source .venv/bin/activate
pip install -r python/requirements.txt
uvicorn python.main:app --env-file .env --port 8080
```

Both serve the same routes on port 8080:

| Route | What calls it |
|---|---|
| `POST /webhooks/chargezen` | Chargezen's signed webhooks. Verifies the signature, drops repeated `webhook-id`s, forwards `sms.received` and `sms.opted_out`, and acknowledges other topics. |
| `POST /webhooks/call-ended` | A "Call ended" flow's Webhook step. Checks the `Authorization` header and forwards the call fields. |
| `GET /calling-hours?timezone=America/Chicago` | Your own systems, before a call. |
| `GET /health` | Your host's health check. |

Smoke-test the running server:

```bash
curl http://localhost:8080/health
curl "http://localhost:8080/calling-hours?timezone=America/Chicago"
```

### 1. Text-message webhooks

Add an endpoint under **Settings > API keys > Webhooks** pointing at `https://<your-app>/webhooks/chargezen`, choose `sms.received` and `sms.opted_out`, and put its secret in `CHARGEZEN_WEBHOOK_SECRET`. Each delivery is `{"id", "type", "timestamp", "data"}` with the Standard Webhooks headers `webhook-id`, `webhook-timestamp` and `webhook-signature`. A delivery that isn't answered with a 2xx within 10 seconds is retried, so this server answers `502` when forwarding fails and Chargezen tries again later.

| Topic | `data` |
|---|---|
| `sms.received` | `from`, `to`, `text`, `message_id`, `received_at` |
| `sms.opted_out` | `phone`, `channel` (`sms`, `whatsapp` or `voice`), `status`, `occurred_at`. A `voice` event means the person asked not to be phoned (`status: "opted_out"`), which doesn't stop their texts, or asked to be phoned again (`status: "opted_in"`). |

### 2. Call ended flow → Webhook step

In Chargezen, create a flow that starts on **Call ended** and add a **Webhook** step:

- URL: `https://<your-app>/webhooks/call-ended` (HTTPS only).
- Header: `Authorization` = `Bearer <CALL_FLOW_WEBHOOK_TOKEN>`. Header values are secrets you set in the flow builder.
- Body: a JSON object whose values come from the call or the person. This receiver reads these keys:

```json
{
  "voice_call_id":        {"$flow": {"source": "trigger_event", "property": "voice_call_id"}},
  "call_direction":       {"$flow": {"source": "trigger_event", "property": "call_direction"}},
  "call_answered":        {"$flow": {"source": "trigger_event", "property": "call_answered"}},
  "call_seconds":         {"$flow": {"source": "trigger_event", "property": "call_seconds"}},
  "call_outcome":         {"$flow": {"source": "trigger_event", "property": "call_outcome"}},
  "call_summary":         {"$flow": {"source": "trigger_event", "property": "call_summary"}},
  "call_caller_name":     {"$flow": {"source": "trigger_event", "property": "call_caller_name"}},
  "call_callback_number": {"$flow": {"source": "trigger_event", "property": "call_callback_number"}},
  "call_reason":          {"$flow": {"source": "trigger_event", "property": "call_reason"}},
  "phone":                {"$flow": {"source": "profile", "property": {"kind": "field", "key": "primary_phone_e164"}}},
  "email":                {"$flow": {"source": "profile", "property": {"kind": "field", "key": "primary_email"}}},
  "first_name":           {"$flow": {"source": "profile", "property": {"kind": "field", "key": "first_name"}}},
  "last_name":            {"$flow": {"source": "profile", "property": {"kind": "field", "key": "last_name"}}}
}
```

Know how this step behaves before you rely on it:

- It is **not signed** the Standard Webhooks way; the header you set is the only proof it came from your flow.
- It is **sent once** with a 10-second deadline and **never retried**; the flow run's log shows whether it was accepted.
- A call starts the flow only when the caller is a known person (a caller with no caller ID starts nothing).
- `call_outcome` and `call_summary` are filled in when AI call summaries are on; `call_caller_name`, `call_callback_number` and `call_reason` only when the agent took a message.
- Adding, changing or turning on a Webhook step needs your personal two-factor authentication.

### 3. Calling-hours helper

`GET /calling-hours?timezone=<IANA zone>` returns the recipient's local hour and whether it falls inside `CALLING_WINDOW_START_HOUR`..`CALLING_WINDOW_END_HOUR`. It is a starting point, not a compliance check: some states set narrower hours or other rules.

## Canonical Docs, Markdown Mirrors & Agent Skills

- Concierge docs: https://chargezen.com/docs/concierge ([Markdown mirror](https://chargezen.com/docs/concierge.md))
- Concierge templates: https://chargezen.com/concierge/templates ([Markdown mirror](https://chargezen.com/concierge/templates.md))
- Calling rules: https://chargezen.com/compliance/calling-rules
- Hosted Concierge MCP (read calls, inbox and more): `claude mcp add --transport http concierge https://mcp.chargezen.com/mcp/concierge`
- Open Agent Skills: `npx skills add Chargezen/skills`

## Troubleshooting

- **`401` on `/webhooks/chargezen`:** the secret doesn't match the endpoint (copy it again, including `whsec_`), the body was changed before verification (verify the raw bytes), or the server clock is more than 5 minutes off.
- **`401` on `/webhooks/call-ended`:** the step's `Authorization` header isn't exactly `Bearer ` followed by `CALL_FLOW_WEBHOOK_TOKEN`, or the token isn't set.
- **`502`:** the downstream URL refused or timed out (5-second limit, since Chargezen waits 10 seconds). Signed webhooks are retried; the call flow's Webhook step is not.
- **Compliance (not legal advice):** honor recipients' local calling hours, state rules, opt-outs (including `sms.opted_out` events with `channel: "voice"`) and AI disclosure on outbound calls and texts. See https://chargezen.com/compliance/calling-rules.

## Honest Scope Note

If you are building your own telephony product and want low-level control of speech-to-text, the model and text-to-speech, with custom HTTP tools called during the call, **Vapi** or **Retell AI** fit that better. Concierge fits teams that want phone and text agents, a shared inbox and a phone app ready to use, and are fine receiving call results through flows and reading calls through MCP.

## License

MIT — see [LICENSE](LICENSE).
