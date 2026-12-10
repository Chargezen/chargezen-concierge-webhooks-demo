"""Python FastAPI version of the Chargezen webhooks demo (same routes as node/server.mjs)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import time
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from fastapi import FastAPI, Header, HTTPException, Request

app = FastAPI(title="Chargezen Concierge Webhooks Demo", version="2.0.0")

WEBHOOK_SECRET = os.getenv("CHARGEZEN_WEBHOOK_SECRET", "").strip()
CALL_FLOW_TOKEN = os.getenv("CALL_FLOW_WEBHOOK_TOKEN", "").strip()
DOWNSTREAM_URL = os.getenv("DOWNSTREAM_CRM_WEBHOOK_URL", "").strip()
START_HOUR = int(os.getenv("CALLING_WINDOW_START_HOUR", "8"))
END_HOUR = int(os.getenv("CALLING_WINDOW_END_HOUR", "20"))
TOLERANCE_SECONDS = 300

# Demo only: webhook ids already handled, kept in memory. This set grows without bound and is lost on restart.
# In production, keep handled ids in your database or Redis for a few days (Chargezen retries for about 4.4 hours,
# always with the same webhook-id).
SEEN_WEBHOOK_IDS: set[str] = set()

CALL_FIELDS = (
    "voice_call_id", "call_direction", "call_answered", "call_seconds", "call_outcome", "call_summary",
    "call_caller_name", "call_callback_number", "call_reason", "phone", "email", "first_name", "last_name",
)


def verify_standard_webhook(
    raw_body: bytes, webhook_id: str, timestamp: str, signature: str, secret: str, now_ts: int | None = None
) -> bool:
    if not (webhook_id and timestamp and signature and secret):
        return False
    try:
        ts = int(timestamp)
        key = base64.b64decode(secret.removeprefix("whsec_"), validate=True)
    except (ValueError, TypeError):
        return False
    current = int(time.time()) if now_ts is None else now_ts
    if abs(current - ts) > TOLERANCE_SECONDS:
        return False

    signed = f"{webhook_id}.{timestamp}.".encode("utf-8") + raw_body
    expected = base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode("ascii")
    return any(
        token.startswith("v1,") and hmac.compare_digest(expected, token.removeprefix("v1,"))
        for token in signature.split()
    )


def calling_hours(timezone: str | None) -> dict[str, Any]:
    """The recipient's local hour and whether it is inside the window. State rules can be stricter."""
    tz = timezone or "America/New_York"
    local_hour = datetime.now(ZoneInfo(tz)).hour
    return {
        "timezone": tz,
        "local_hour": local_hour,
        "window": {"start_hour": START_HOUR, "end_hour": END_HOUR},
        "allowed_now": START_HOUR <= local_hour < END_HOUR,
    }


def crm_record_for(event: dict[str, Any]) -> dict[str, Any] | None:
    """CRM record for sms.received ({from, to, text, message_id, received_at}) and sms.opted_out
    ({phone, channel, status, occurred_at}); None for other topics. A picture message arrives as sms.received
    without picture links. A voice opt-out means "don't phone me" and leaves texts alone."""
    data = event.get("data") or {}
    if event.get("type") == "sms.received":
        return {
            "source": "chargezen",
            "kind": "text_received",
            "event_id": event.get("id"),
            "from": data.get("from"),
            "to": data.get("to"),
            "text": data.get("text") or "",
            "message_id": data.get("message_id"),
            "received_at": data.get("received_at") or event.get("timestamp"),
        }
    if event.get("type") == "sms.opted_out":
        voice = data.get("channel") == "voice"
        return {
            "source": "chargezen",
            "kind": "calling_preference" if voice else "messaging_opt_out",
            "event_id": event.get("id"),
            "phone": data.get("phone"),
            "channel": data.get("channel"),
            "status": data.get("status"),
            "do_not_call": (data.get("status") == "opted_out") if voice else None,
            "occurred_at": data.get("occurred_at") or event.get("timestamp"),
        }
    return None


def crm_record_for_call(body: dict[str, Any]) -> dict[str, Any]:
    return {"source": "chargezen", "kind": "call_ended", **{field: body.get(field) for field in CALL_FIELDS}}


async def forward(record: dict[str, Any]) -> bool:
    if not DOWNSTREAM_URL:
        return False
    async with httpx.AsyncClient(timeout=5.0) as client:  # Chargezen waits 10 seconds for an answer
        res = await client.post(DOWNSTREAM_URL, json=record)
    res.raise_for_status()
    return True


async def _json_object(request: Request) -> dict[str, Any]:
    try:
        body = await request.json()
    except ValueError as error:
        raise HTTPException(status_code=400, detail="Invalid JSON") from error
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Expected a JSON object")
    return body


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/webhooks/chargezen")
async def chargezen_webhook(request: Request) -> dict[str, Any]:
    raw_body = await request.body()
    webhook_id = request.headers.get("webhook-id", "")
    valid = verify_standard_webhook(
        raw_body,
        webhook_id,
        request.headers.get("webhook-timestamp", ""),
        request.headers.get("webhook-signature", ""),
        WEBHOOK_SECRET,
    )
    if not valid:
        raise HTTPException(status_code=401, detail="Invalid Chargezen webhook signature")
    if webhook_id in SEEN_WEBHOOK_IDS:
        return {"received": True, "duplicate": True}

    event = await _json_object(request)
    record = crm_record_for(event)
    if record is None:
        SEEN_WEBHOOK_IDS.add(webhook_id)
        return {"received": True, "forwarded": False, "type": event.get("type")}
    try:
        forwarded = await forward(record)
    except httpx.HTTPError as error:
        # A non-2xx answer makes Chargezen retry this delivery later with the same webhook-id.
        raise HTTPException(status_code=502, detail=f"Forwarding failed: {error}") from error
    SEEN_WEBHOOK_IDS.add(webhook_id)
    return {"received": True, "type": event.get("type"), "forwarded": forwarded}


@app.post("/webhooks/call-ended")
async def call_ended(request: Request, authorization: str = Header(default="")) -> dict[str, Any]:
    """A "Call ended" flow's Webhook step: unsigned, authenticated by the header you set on the step, sent once."""
    if not CALL_FLOW_TOKEN or not hmac.compare_digest(authorization.encode(), f"Bearer {CALL_FLOW_TOKEN}".encode()):
        raise HTTPException(status_code=401, detail="Unauthorized")
    body = await _json_object(request)
    try:
        forwarded = await forward(crm_record_for_call(body))
    except httpx.HTTPError as error:
        raise HTTPException(status_code=502, detail=f"Forwarding failed: {error}") from error
    return {"received": True, "forwarded": forwarded}


@app.get("/calling-hours")
async def calling_hours_route(timezone: str = "America/New_York") -> dict[str, Any]:
    try:
        return calling_hours(timezone)
    except (ZoneInfoNotFoundError, ValueError) as error:
        raise HTTPException(status_code=400, detail="Unknown IANA timezone, e.g. America/Chicago") from error
