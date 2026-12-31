"""One opt-in snapshot of the local Hamlib rigctld default protocol."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import math
import re

from fastapi import APIRouter, HTTPException, Request, Response

router = APIRouter(prefix="/api/radio")


async def read_snapshot() -> dict:
    reader, writer = await asyncio.open_connection("127.0.0.1", 4532, limit=128)

    async def line() -> str:
        data = await reader.readline()
        if not data.endswith(b"\n"):
            raise ValueError("short response")
        return data.decode("ascii").strip()

    async def query(command: bytes) -> str:
        writer.write(command)
        await writer.drain()
        return await line()

    try:
        hz = float(await query(b"f\n"))
        if not 0 < hz < 1e12:
            raise ValueError("frequency")
        mode = await query(b"m\n")
        if not re.fullmatch(r"[A-Za-z0-9_+-]{1,20}", mode):
            raise ValueError("mode")
        width = int(await line())
        if not -1 <= width <= 100_000_000:
            raise ValueError("passband")
        # Hamlib STRENGTH is dB relative to S9. Many backends lack a meter.
        signal = await query(b"l STRENGTH\n")
        level = None if re.fullmatch(r"RPRT -\d+", signal) else float(signal)
        if level is not None and (not math.isfinite(level) or abs(level) > 200):
            raise ValueError("strength")
        return dict(hz=hz, mode=mode, passband_hz=width if width > 0 else None,
                    strength_db_s9=level, checked_at=datetime.now(timezone.utc).isoformat())
    finally:
        writer.close()


@router.post("/snapshot")
async def snapshot(request: Request, response: Response) -> dict:
    host = request.headers.get("host", "").lower()
    if (not request.client or request.client.host not in ("127.0.0.1", "::1")
            or not re.fullmatch(r"(localhost|127\.0\.0\.1|\[::1\])(:\d+)?", host)
            or request.headers.get("origin") != f"{request.url.scheme}://{host}"
            or request.headers.get("x-skywave") != "radio"):
        raise HTTPException(403, "Open Skywave on the same computer as rigctld.")
    response.headers["Cache-Control"] = "no-store"
    try:
        return await asyncio.wait_for(read_snapshot(), timeout=3)
    except (OSError, asyncio.TimeoutError) as exc:
        raise HTTPException(503, "No reply from rigctld on 127.0.0.1:4532. Check Hamlib and the radio connection.") from exc
    except ValueError as exc:
        raise HTTPException(502, "Unexpected rigctld reply. Use the default protocol without VFO argument mode.") from exc
