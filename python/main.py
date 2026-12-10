"""Python FastAPI companion server for Chargezen Concierge mid-call REST tools and post-call webhooks."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import time
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import FastAPI, Header, HTTPException, Request
from pydantic import BaseModel, Field

app = FastAPI(title="Chargezen Concierge Voice Tools & Webhooks", version="1.0.0")

TOOL_TOKEN = os.getenv("CONCIERGE_TOOL_BEARER_TOKEN", "").strip()
WEBHOOK_SECRET = os.getenv("CHARGEZEN_WEBHOOK_SECRET", "").strip()
START_HOUR = int(os.getenv("CALLING_WINDOW_START_HOUR", "8"))
END_HOUR = int(os.getenv("CALLING_WINDOW_END_HOUR", "20"))
TOLERANCE_SECONDS = 300


class DispatchCheckInput(BaseModel):
    zip_code: str = Field(..., min_length=3, max_length=20)
    service_type: str = Field(default="hvac_repair", max_length=80)
    recipient_timezone: str = Field(default="America/New_York")
    is_emergency: bool = Field(default=False)
    mms_photo_urls: list[str] = Field(default_factory=list)


def verify_standard_webhook(raw_body: bytes, webhook_id: str, timestamp: str, signature: str, secret: str) -> bool:
    if not (webhook_id and timestamp and signature and secret):
        return False
    try:
        ts = int(timestamp)
        key = base64.b64decode(secret.removeprefix("whsec_"), validate=True)
    except (ValueError, TypeError):
        return False
    if abs(int(time.time()) - ts) > TOLERANCE_SECONDS:
        return False

    signed = f"{webhook_id}.{timestamp}.".encode("utf-8") + raw_body
    expected = base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode("ascii")
    return any(
        token.startswith("v1,") and hmac.compare_digest(expected, token.removeprefix("v1,"))
        for token in signature.split()
    )


@app.post("/tools/check-dispatch-availability")
async def check_dispatch(payload: DispatchCheckInput, authorization: str = Header(default="")) -> dict[str, Any]:
    if TOOL_TOKEN and authorization != f"Bearer {TOOL_TOKEN}":
        raise HTTPException(status_code=401, detail="Unauthorized tool call")
    local_hour = datetime.now(ZoneInfo(payload.recipient_timezone)).hour
    return {
        "zip_code": payload.zip_code,
        "service_type": payload.service_type,
        "mms_photo_count": len(payload.mms_photo_urls),
        "next_available_windows": ["Today 2:00 PM - 4:00 PM", "Tomorrow 9:00 AM - 11:00 AM"],
        "outbound_callback_allowed_now": START_HOUR <= local_hour < END_HOUR,
        "recommend_live_handoff": payload.is_emergency,
    }


@app.post("/webhooks/concierge-call-ended")
async def call_ended_webhook(request: Request) -> dict[str, Any]:
    raw_body = await request.body()
    valid = verify_standard_webhook(
        raw_body,
        request.headers.get("webhook-id", ""),
        request.headers.get("webhook-timestamp", ""),
        request.headers.get("webhook-signature", ""),
        WEBHOOK_SECRET,
    )
    if not valid:
        raise HTTPException(status_code=401, detail="Invalid Chargezen webhook signature")
    event = await request.json()
    return {"received": True, "webhook_id": request.headers.get("webhook-id"), "type": event.get("type")}
