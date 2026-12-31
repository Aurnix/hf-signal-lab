"""Local Fireball v0.2 bridge. Only STATUS and the in-memory loopback CLI."""
from __future__ import annotations

import asyncio
import base64
import json
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from .wx_bundle import decode_wx_grid_v2


def _local(request: Request, response: Response) -> None:
    # Skywave can listen on a LAN for PWS uploads. Do not expose the radio
    # status or launch a local benchmark for remote or cross-origin callers.
    host = request.headers.get("host", "").lower()
    if (not request.client or request.client.host not in ("127.0.0.1", "::1")
            or not re.fullmatch(r"(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?", host)
            or request.headers.get("origin") not in (None, f"{request.url.scheme}://{host}")
            or request.headers.get("x-signal-lab") != "fireball"):
        raise HTTPException(403, "Open Skywave on localhost on the modem computer.")
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(prefix="/api/fireball", dependencies=[Depends(_local)])
_busy = threading.Lock()


def _number(d: dict, key: str, lo: int, hi: int, whole: bool = True):
    n = d.get(key)
    if type(n) not in (int, float) or (whole and type(n) is not int) or not lo <= n <= hi or not math.isfinite(n):
        raise ValueError(key)
    return n


def clean_status(line: str, call: str) -> dict:
    data = json.loads(line)
    if not isinstance(data, dict) or data.get("callsign") != call:
        raise ValueError("callsign")
    state = data.get("state")
    peer = data.get("peer")
    if state not in ("IDLE", "CALLING", "CONNECTED", "DISCONNECTING") or not isinstance(peer, str) or not re.fullmatch(r"[A-Za-z0-9/-]{0,24}", peer):
        raise ValueError("state")
    if any(type(data.get(k)) is not bool for k in ("ptt", "use_l4")):
        raise ValueError("flags")
    out = {k: data[k] for k in ("callsign", "state", "peer", "ptt", "use_l4")}
    for key in ("tx_app_bytes", "tx_wire_bytes", "rx_app_bytes", "tx_buffer_bytes"):
        out[key] = _number(data, key, 0, 2**53 - 1)
    for key in ("tx_mcs", "rx_mcs"):
        out[key] = _number(data, key, -2, 11) if state == "CONNECTED" else None
    out["air_s"] = _number(data, "air_s", 0, 1e9, False)
    out["snr_2500_db"] = _number(data, "snr_2500_db", -200, 200, False) if state == "CONNECTED" else None
    out["max_bw_hz"] = _number(data, "max_bw_hz", 100, 2800)
    out["checked_at"] = datetime.now(timezone.utc).isoformat()
    return out


async def read_tnc() -> dict:
    # Never open the data socket or allow a caller-specified host/command.
    reader, writer = await asyncio.open_connection("127.0.0.1", 8300, limit=4096)
    try:
        greeting = (await reader.readline()).decode("ascii").rstrip("\r\n")
        match = re.fullmatch(r"OK FIREBALL v0\.2 ([A-Za-z0-9/-]{1,24})", greeting)
        if not match:
            raise ValueError("greeting")
        writer.write(b"STATUS\r\n")
        await writer.drain()
        for _ in range(24):
            line = await reader.readline()
            if not line:
                break
            if line.startswith(b"STATUS ") and line.endswith(b"\n"):
                return clean_status(line[7:].decode("ascii"), match[1])
        raise ValueError("no status")
    finally:
        writer.close()


@router.post("/status")
async def modem_status() -> dict:
    try:
        return await asyncio.wait_for(read_tnc(), timeout=2.5)
    except (OSError, asyncio.TimeoutError) as exc:
        raise HTTPException(503, "No response from the local Fireball TNC on port 8300.") from exc
    except (ValueError, RecursionError) as exc:
        raise HTTPException(502, "Expected a Fireball v0.2 greeting and STATUS reply.") from exc


class Trial(BaseModel):
    wire_b64: str = Field(min_length=16, max_length=5500)
    burst: Literal[1, 2, 3, 4, 5] = 1
    snr_db: Literal[5, 10, 15, 20] = 10


def validated_frame(encoded: str) -> bytes:
    raw = base64.b64decode(encoded, validate=True)
    if not 12 <= len(raw) <= 4096 or len(raw) != 12 + int.from_bytes(raw[6:8], "big"):
        raise ValueError("frame length")
    decode_wx_grid_v2(raw)
    return raw


def parse_pass(text: str, payload_size: int, snr: int) -> dict:
    # Only accept a successful end-to-end byte comparison at the requested SNR.
    head = re.search(r"^Loopback PASS \| AWGN SNR=\+?(\d+(?:\.\d+)?) dB ", text, re.M)
    size = re.search(r"Payload: (\d+) B app -> (\d+) B wire .*?MCS path: \[([0-9, \-]*)\] \| Bursts TX=(\d+) \(ctrl=(\d+)\)", text)
    time = re.search(r"Simulated on-air session time \(incl\. connect/ACK/disc/turnaround\): ([\d.]+) s", text)
    rates = re.search(r"Whole-session net: ([\d,.]+) bps RAW \| ([\d,.]+) bps EFFECTIVE", text)
    if not (head and size and time and rates) or float(head[1]) != snr or int(size[1]) != payload_size:
        raise ValueError("unexpected loopback output")
    path = [int(m) for m in size[3].split(",") if m.strip()]
    wire, seconds = int(size[2]), float(time[1])
    raw_bps, effective_bps = (float(n.replace(",", "")) for n in rates.groups())
    if (not path or any(m < -2 or m > 11 for m in path) or not 0 < wire <= 8192
            or not 0 < seconds <= 86400 or not 0 < raw_bps <= 1e6 or not 0 < effective_bps <= 1e6):
        raise ValueError("invalid loopback counters")
    return dict(app_bytes=payload_size, wire_bytes=wire, seconds=seconds, snr_db=snr, mcs=path,
                bursts=int(size[4]), controls=int(size[5]), raw_bps=raw_bps, effective_bps=effective_bps)


def run_trial(python: Path, frame: bytes, snr: int, burst: int) -> dict:
    with tempfile.TemporaryDirectory(prefix="signal-lab-wx2-") as folder:
        payload = Path(folder) / "packet.wx2"
        payload.write_bytes(frame)
        result = subprocess.run(
            [str(python), "-I", "-B", "-m", "hf_ai_modem.cli", "loopback",
             "--snr", str(snr), "--burst", str(burst), "--bw", "2400", "--payload-file", str(payload)],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=150, cwd=folder,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    if result.returncode != 0:
        raise ValueError("trial failed")
    return parse_pass(result.stdout.decode("utf-8", errors="replace"), len(frame), snr)


@router.post("/loopback")
def loopback(trial: Trial) -> dict:
    python = Path(os.getenv("HF_FIREBALL_PYTHON", ""))
    if not python.is_absolute() or not python.is_file():
        raise HTTPException(503, "Set HF_FIREBALL_PYTHON to the Fireball environment’s Python executable and restart Skywave.")
    try:
        frame = validated_frame(trial.wire_b64)
    except (ValueError, TypeError, IndexError, OverflowError) as exc:
        raise HTTPException(422, "Choose a valid WX2 frame with a matching CRC.") from exc
    if not _busy.acquire(blocking=False):
        raise HTTPException(409, "A loopback is still running. Try again after it finishes.")
    try:
        return {**run_trial(python, frame, trial.snr_db, trial.burst), "burst": trial.burst}
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(504, "The trial exceeded 150 seconds. Try a higher SNR.") from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(502, "No verified round trip. Check Fireball v0.2 installation or try a higher SNR.") from exc
    finally:
        _busy.release()
