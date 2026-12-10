# Chargezen Concierge AI Voice Mid-Call Tools & Webhooks Demo (Node/TS + Python FastAPI)

Reference mid-call REST API tool server and Standard Webhooks (`whsec_*`) post-call receiver (available in both zero-dependency Node.js and Python FastAPI) for Chargezen Concierge 25-language AI voice agents — including inbound MMS photo intake, local calling-hour compliance checks, and webhook forwarding to ServiceTitan or Jobber. Concierge starts at **US$20/mo** (20,000 credits; **$0/seat**, **$0/resolution**).

## Environment Variables (`.env.example`)

| Variable | Required | `ShopApiKey` Scope | Description |
|---|---|---|---|
| `CONCIERGE_TOOL_BEARER_TOKEN` | Yes (mid-call tools) | — | Bearer token configured on your Concierge custom HTTP tool. |
| `CHARGEZEN_WEBHOOK_SECRET` | Yes (webhooks) | — | Standard Webhooks secret (`whsec_<base64>`) from Chargezen Settings → API keys → Webhooks. |
| `DOWNSTREAM_CRM_WEBHOOK_URL` | Optional | — | Webhook/Zapier/Make URL forwarding summaries + MMS photos to ServiceTitan, Jobber, or Follow Up Boss. |
| `CALLING_WINDOW_START_HOUR` | No | — | Recipient local start hour (default `8`, i.e., 8:00 AM). |
| `CALLING_WINDOW_END_HOUR` | No | — | Recipient local end hour (default `20`, i.e., 8:00 PM). |

## 60-Second Quickstart

```bash
git clone https://github.com/Chargezen/chargezen-concierge-voice-webhooks-demo.git
cd chargezen-concierge-voice-webhooks-demo
cp .env.example .env

# Option A — Zero-dependency Node.js
npm run start:node

# Option B — Python FastAPI
pip install fastapi uvicorn pydantic
uvicorn python.main:app --reload --port 8080
```

Smoke-test the mid-call dispatch tool endpoint:

```bash
curl -X POST http://localhost:8080/tools/check-dispatch-availability \
  -H "Authorization: Bearer $CONCIERGE_TOOL_BEARER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"zip_code":"78701","service_type":"hvac_repair","recipient_timezone":"America/Chicago","is_emergency":true,"mms_photo_urls":["https://example.com/unit-label.jpg"]}'
```

## Canonical Docs, Markdown Mirrors & Agent Skills

- Concierge docs: https://chargezen.com/docs/concierge ([Markdown mirror](https://chargezen.com/docs/concierge.md))
- Concierge voice templates: https://chargezen.com/concierge/templates ([Markdown mirror](https://chargezen.com/concierge/templates.md))
- Hosted Concierge MCP: `claude mcp add --transport http concierge https://mcp.chargezen.com/mcp/concierge`
- Open Agent Skills: `npx skills add Chargezen/skills`

## Troubleshooting & Deliverability

- **Compliance note (not legal advice):** Always enforce recipient local calling hours, state rules (such as FL FTSA / OK OTSA), opt-outs, and AI disclosure notices on outbound voice/SMS workflows (see https://chargezen.com/compliance/calling-rules).
- **Retain phone safety tools:** Every Concierge phone agent must keep `end_call` and `set_call_preference` attached.
- **External vertical integrations:** ServiceTitan, Jobber, Housecall Pro, and Follow Up Boss connect via verified post-call webhooks, Zapier/Make, or custom mid-call HTTP/MCP tools rather than claiming direct dispatch-board write-backs.
- **Error codes:** `401` = mismatched bearer token or invalid `whsec_*` Standard Webhooks signature; `504` = mid-call tool exceeded timeout (keep tool responses under 2 seconds for natural voice pacing).

## Honest Scope Note

If you are building a bespoke developer telephony product from scratch and want full low-level control over custom STT/LLM/TTS pipelines without a bundled phone app or shared inbox, **Vapi** or **Retell AI** fit DIY voice-SaaS engineering stacks well. Chargezen Concierge wins for SMBs and agencies wanting turnkey 25-language AI voice, warm live handoffs on the Finn iPhone app, inbound MMS photos, and a shared inbox from `$20/mo` at `$0/seat`.

## License

MIT — see [LICENSE](LICENSE).
