"""Source freshness is independent of HTTP success and dashboard assembly time."""
from datetime import datetime, timedelta, timezone
import math
import time
from typing import Any


def number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (TypeError, ValueError, OverflowError):
        return None


def parse_utc(value: Any) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(value))
        return dt.astimezone(timezone.utc) if dt.tzinfo else None
    except (TypeError, ValueError, OverflowError):
        return None


def status(origin: str, received: datetime | None = None, ttl: int = 300, *,
           observed: datetime | None = None, max_age: int | None = None,
           stale: bool = False, supported: bool = True) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    deadline = received + timedelta(seconds=ttl) if received else None
    if observed and max_age and deadline:
        deadline = min(deadline, observed + timedelta(seconds=max_age))
    if not supported:
        state = "unsupported"
    elif not received:
        state = "unavailable"
    elif stale or now >= deadline or (observed or received) > now + timedelta(minutes=5):
        state = "stale"
    else:
        state = "fresh"
    return {
        "origin": origin, "state": state,
        "received_at": received.isoformat() if received else None,
        "observed_at": observed.isoformat() if observed else None,
        "expires_at": deadline.isoformat() if deadline else None,
    }


def cached_status(origin: str, entry: tuple | None, ttl: int, **kwargs) -> dict[str, Any]:
    if entry is None:
        return status(origin, **kwargs)
    age = time.monotonic() - entry[0]
    received = entry[2] if len(entry) > 2 else datetime.now(timezone.utc) - timedelta(seconds=age)
    return status(origin, received, ttl, stale=age >= ttl, **kwargs)
