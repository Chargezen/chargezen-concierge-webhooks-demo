import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.PORT || 8080);
const WEBHOOK_SECRET = process.env.CHARGEZEN_WEBHOOK_SECRET || '';
const CALL_FLOW_TOKEN = process.env.CALL_FLOW_WEBHOOK_TOKEN || '';
const DOWNSTREAM_URL = process.env.DOWNSTREAM_CRM_WEBHOOK_URL || '';
const START_HOUR = Number(process.env.CALLING_WINDOW_START_HOUR || 8);
const END_HOUR = Number(process.env.CALLING_WINDOW_END_HOUR || 20);
const WEBHOOK_TOLERANCE_SECONDS = 300;
const MAX_BODY_BYTES = 1024 * 1024;

// Demo only: webhook ids already handled, kept in memory. This set grows without bound and is lost on restart.
// In production, keep handled ids in your database or Redis for a few days (Chargezen retries for about 4.4 hours,
// always with the same webhook-id).
const seenWebhookIds = new Set();

export function verifyStandardWebhook(rawBody, headers, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  const id = headers['webhook-id'] || '';
  const tsStr = headers['webhook-timestamp'] || '';
  const sig = headers['webhook-signature'] || '';
  if (!id || !tsStr || !sig || !secret) return false;

  const ts = Number.parseInt(String(tsStr), 10);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > WEBHOOK_TOLERANCE_SECONDS) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${tsStr}.${rawBody}`, 'utf8').digest('base64');
  const expectedBuf = Buffer.from(expected, 'utf8');

  return String(sig)
    .split(/\s+/)
    .some((token) => {
      if (!token.startsWith('v1,')) return false;
      const providedBuf = Buffer.from(token.slice(3), 'utf8');
      return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
    });
}

// The recipient's local hour, and whether it falls in CALLING_WINDOW_START_HOUR..CALLING_WINDOW_END_HOUR.
// A starting point only: state rules can be stricter (see https://chargezen.com/compliance/calling-rules).
export function callingHours(ianaTimezone, now = new Date()) {
  const timezone = ianaTimezone || 'America/New_York';
  const hourStr = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' }).format(now);
  const localHour = Number.parseInt(hourStr, 10);
  return {
    timezone,
    local_hour: localHour,
    window: { start_hour: START_HOUR, end_hour: END_HOUR },
    allowed_now: localHour >= START_HOUR && localHour < END_HOUR,
  };
}

// The CRM record for a verified text-message webhook, built only from the fields Chargezen sends.
// sms.received data: { from, to, text, message_id, received_at }. A picture message arrives as sms.received
// once its attachments are saved, but the payload carries no picture links: open the conversation in Chargezen.
// sms.opted_out data: { phone, channel, status, occurred_at }. channel is sms, whatsapp or voice; a voice event
// means "don't phone me" (status opted_out) or "you may phone me again" (status opted_in), and leaves texts alone.
export function crmRecordFor(event) {
  const data = event.data || {};
  if (event.type === 'sms.received') {
    return {
      source: 'chargezen',
      kind: 'text_received',
      event_id: event.id,
      from: data.from ?? null,
      to: data.to ?? null,
      text: data.text ?? '',
      message_id: data.message_id ?? null,
      received_at: data.received_at ?? event.timestamp,
    };
  }
  if (event.type === 'sms.opted_out') {
    return {
      source: 'chargezen',
      kind: data.channel === 'voice' ? 'calling_preference' : 'messaging_opt_out',
      event_id: event.id,
      phone: data.phone ?? null,
      channel: data.channel ?? null,
      status: data.status ?? null,
      do_not_call: data.channel === 'voice' ? data.status === 'opted_out' : null,
      occurred_at: data.occurred_at ?? event.timestamp,
    };
  }
  return null;
}

// The CRM record for a "Call ended" flow's Webhook step. Its JSON body is whatever the flow builder puts in it;
// this reads the keys suggested in the README, each filled from the Call ended trigger or the person's profile.
const CALL_FIELDS = [
  'voice_call_id', 'call_direction', 'call_answered', 'call_seconds', 'call_outcome', 'call_summary',
  'call_caller_name', 'call_callback_number', 'call_reason', 'phone', 'email', 'first_name', 'last_name',
];
export function crmRecordForCall(body) {
  const record = { source: 'chargezen', kind: 'call_ended' };
  for (const field of CALL_FIELDS) record[field] = body?.[field] ?? null;
  return record;
}

async function forward(record) {
  if (!DOWNSTREAM_URL) return { forwarded: false };
  const res = await fetch(DOWNSTREAM_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(record),
    signal: AbortSignal.timeout(5000), // Chargezen waits 10 seconds for an answer
  });
  if (!res.ok) throw new Error(`downstream answered HTTP ${res.status}`);
  return { forwarded: true };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function sameSecret(provided, expected) {
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, { status: 'ok' });
  }

  // 1. Signed Chargezen webhooks (Settings > API keys > Webhooks): sms.received and sms.opted_out are forwarded.
  if (req.method === 'POST' && url.pathname === '/webhooks/chargezen') {
    const rawBody = await readBody(req).catch(() => null);
    if (rawBody === null) return sendJson(res, 413, { error: 'Body too large' });
    if (!verifyStandardWebhook(rawBody, req.headers, WEBHOOK_SECRET)) {
      return sendJson(res, 401, { error: 'Invalid Chargezen webhook signature' });
    }
    const webhookId = req.headers['webhook-id'];
    if (seenWebhookIds.has(webhookId)) return sendJson(res, 200, { received: true, duplicate: true });

    const event = parseJson(rawBody);
    if (!event) return sendJson(res, 400, { error: 'Invalid JSON' });
    const record = crmRecordFor(event);
    if (!record) {
      seenWebhookIds.add(webhookId);
      return sendJson(res, 200, { received: true, forwarded: false, type: event.type });
    }
    try {
      const result = await forward(record);
      seenWebhookIds.add(webhookId);
      return sendJson(res, 200, { received: true, type: event.type, ...result });
    } catch (error) {
      // A non-2xx answer makes Chargezen retry this delivery later with the same webhook-id.
      return sendJson(res, 502, { error: `Forwarding failed: ${error.message}` });
    }
  }

  // 2. A "Call ended" flow's Webhook step. It is not signed; the flow sends the Authorization header you set on
  // the step. It is sent once and never retried, so this answers whatever happens downstream.
  if (req.method === 'POST' && url.pathname === '/webhooks/call-ended') {
    if (!CALL_FLOW_TOKEN || !sameSecret(req.headers.authorization || '', `Bearer ${CALL_FLOW_TOKEN}`)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const rawBody = await readBody(req).catch(() => null);
    const body = rawBody === null ? null : parseJson(rawBody);
    if (!body) return sendJson(res, 400, { error: 'Invalid JSON' });
    try {
      return sendJson(res, 200, { received: true, ...(await forward(crmRecordForCall(body))) });
    } catch (error) {
      return sendJson(res, 502, { error: `Forwarding failed: ${error.message}` });
    }
  }

  // 3. Calling-hours helper for your own systems, before they ask Concierge to phone someone.
  if (req.method === 'GET' && url.pathname === '/calling-hours') {
    try {
      return sendJson(res, 200, callingHours(url.searchParams.get('timezone')));
    } catch {
      return sendJson(res, 400, { error: 'Unknown IANA timezone, e.g. America/Chicago' });
    }
  }

  return sendJson(res, 404, { error: 'Not found' });
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, () => console.log(`Concierge webhooks demo listening on :${PORT}`));
}
