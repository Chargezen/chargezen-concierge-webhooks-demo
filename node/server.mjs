import crypto from 'node:crypto';
import http from 'node:http';

const PORT = Number(process.env.PORT || 8080);
const TOOL_TOKEN = process.env.CONCIERGE_TOOL_BEARER_TOKEN || '';
const WEBHOOK_SECRET = process.env.CHARGEZEN_WEBHOOK_SECRET || '';
const DOWNSTREAM_URL = process.env.DOWNSTREAM_CRM_WEBHOOK_URL || '';
const START_HOUR = Number(process.env.CALLING_WINDOW_START_HOUR || 8);
const END_HOUR = Number(process.env.CALLING_WINDOW_END_HOUR || 20);
const WEBHOOK_TOLERANCE_SECONDS = 300;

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

export function isWithinCallingHours(ianaTimezone, now = new Date()) {
  const hourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: ianaTimezone || 'America/New_York',
    hour: 'numeric',
    hour12: false,
  }).format(now);
  const hour = Number.parseInt(hourStr, 10);
  return hour >= START_HOUR && hour < END_HOUR;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    return sendJson(res, 200, { status: 'ok' });
  }

  // 1. Mid-call REST API tool called live by Chargezen Concierge AI Voice Agent
  if (req.method === 'POST' && req.url === '/tools/check-dispatch-availability') {
    if (TOOL_TOKEN && req.headers.authorization !== `Bearer ${TOOL_TOKEN}`) {
      return sendJson(res, 401, { error: 'Unauthorized tool invocation' });
    }
    const body = JSON.parse((await readBody(req)) || '{}');
    const allowedNow = isWithinCallingHours(body.recipient_timezone);
    return sendJson(res, 200, {
      zip_code: body.zip_code || null,
      service_type: body.service_type || 'general',
      mms_photo_urls: Array.isArray(body.mms_photo_urls) ? body.mms_photo_urls : [],
      next_available_windows: ['Today 2:00 PM - 4:00 PM', 'Tomorrow 9:00 AM - 11:00 AM'],
      outbound_callback_allowed_now: allowedNow,
      recommend_live_handoff: Boolean(body.is_emergency),
    });
  }

  // 2. Post-call webhook receiver forwarding verified summaries + MMS job photos to ServiceTitan/Jobber
  if (req.method === 'POST' && req.url === '/webhooks/concierge-call-ended') {
    const rawBody = await readBody(req);
    if (!verifyStandardWebhook(rawBody, req.headers, WEBHOOK_SECRET)) {
      return sendJson(res, 401, { error: 'Invalid Chargezen webhook signature' });
    }
    const event = JSON.parse(rawBody);
    const crmPayload = {
      source: 'chargezen_concierge',
      event_id: req.headers['webhook-id'],
      event_type: event.type,
      caller_phone: event.data?.caller_phone || null,
      language: event.data?.language || 'en',
      summary: event.data?.summary || '',
      mms_photo_urls: event.data?.mms_photo_urls || [],
    };
    if (DOWNSTREAM_URL) {
      await fetch(DOWNSTREAM_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(crmPayload),
      }).catch(() => null);
    }
    return sendJson(res, 200, { received: true, forwarded: Boolean(DOWNSTREAM_URL) });
  }

  return sendJson(res, 404, { error: 'Not found' });
});

if (process.argv[1]?.endsWith('server.mjs')) {
  server.listen(PORT, () => console.log(`Concierge voice demo listening on :${PORT}`));
}
