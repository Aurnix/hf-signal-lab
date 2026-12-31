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
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from .wx_bundle import decode_wx_grid_v2, encode_wx_grid_v2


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


@router.post("/example")
def short_example() -> dict:
    """Make a repeatable synthetic WX2 without reading any live observations."""
    weather = {"fetched_at": 946684800, "current": {"condition_abbr": "DEMO", "temp_c": 18.2,
               "humidity": 65, "wind_dir_deg": 235, "wind_kt": 12, "baro_hpa": 1014.2}}
    return {"wire_b64": encode_wx_grid_v2(weather, {"sfi": 128, "kp": 2})["wire_b64"]}


# Fixed 2.4 kHz presets for the offline packet comparison. Slot capacity is
# Fireball's LDPC k_bits // 8 less 6 PHY bytes and the 4-byte data header.
PACKET_PRESETS = {5: (4, 229), 10: (6, 420), 15: (7, 532), 20: (10, 987)}


class Trial(BaseModel):
    model_config = ConfigDict(extra="forbid")
    wire_b64: str = Field(min_length=16, max_length=5500)
    burst: Literal[1, 2, 3, 4, 5] = 1
    snr_db: Literal[5, 10, 15, 20] = 10
    fixed_mcs: Literal[4, 6, 7, 10] | None = None
    packet_mode: StrictBool = False
    variable_burst: StrictBool = False
    combined_burst: StrictBool = False
    compact_receipt: StrictBool = False
    turnaround_ms: int = Field(default=550, strict=True, ge=0, le=5000)
    fast_control: StrictBool = False
    use_l4: StrictBool = True


def check_trial(trial: Trial, size: int) -> Trial:
    if trial.compact_receipt and not trial.combined_burst:
        raise HTTPException(422, "Compact receipt requires a combined Direct packet.")
    if not trial.packet_mode and trial.turnaround_ms != 550:
        raise HTTPException(422, "Only Direct packets support a custom modeled turnaround.")
    if trial.combined_burst and not (trial.packet_mode and trial.variable_burst):
        raise HTTPException(422, "Combined burst requires Direct packet with Variable burst.")
    if trial.variable_burst and not trial.packet_mode:
        raise HTTPException(422, "Variable burst is available for Direct packets only.")
    mcs, slot = PACKET_PRESETS[trial.snr_db]
    if trial.fixed_mcs is not None and trial.fixed_mcs != mcs:
        raise HTTPException(422, f"The fixed preset at +{trial.snr_db} dB is MCS {mcs}.")
    # Lower fixed modes are reserved for Fast comparisons with Direct.
    if trial.packet_mode or trial.fixed_mcs in (4, 6, 7):
        if trial.use_l4 or not trial.fast_control or trial.fixed_mcs != mcs:
            raise HTTPException(422, f"Packet trials require raw bytes, fast controls and fixed MCS {mcs}.")
        slots = math.ceil(size / slot)
        if slots > 5:
            raise HTTPException(422, f"Direct packet fits {5*slot} B at MCS {mcs}. Choose Connected or a higher SNR.")
        if "burst" in trial.model_fields_set and trial.burst != slots:
            raise HTTPException(422, f"This packet needs a burst of {slots} subframes at MCS {mcs}.")
        return trial.model_copy(update={"burst": slots})
    return trial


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
    if (not path or any(m < 0 or m > 10 for m in path) or not 0 < wire <= 8192
            or not 0 < int(size[4]) <= 16384 or not 0 < int(size[5]) <= 16384
            or not 0 < seconds <= 86400 or not 0 < raw_bps <= 1e6 or not 0 < effective_bps <= 1e6):
        raise ValueError("invalid loopback counters")
    for n, rate in ((wire, raw_bps), (payload_size, effective_bps)):
        if abs(8 * n - rate * seconds) > .0051 * rate + .051 * seconds:
            raise ValueError("inconsistent text rate")
    return dict(app_bytes=payload_size, wire_bytes=wire, seconds=seconds, snr_db=snr, mcs=path,
                bursts=int(size[4]), controls=int(size[5]), raw_bps=raw_bps, effective_bps=effective_bps)


def packet_blocks(data: dict, trial: Trial, size: int, attempts: int, seconds: float) -> dict:
    """Verify full and variable final slots, including full-length retries."""
    keys = ("variable_burst", "packet_block_history", "packet_full_blocks", "packet_saved_s")
    if not trial.variable_burst and not any(k in data for k in keys):
        return {}  # Older Direct CLI has no block telemetry.
    blocks = data.get("packet_block_history")
    if (data.get("variable_burst") is not trial.variable_burst or not isinstance(blocks, list)
            or len(blocks) != attempts):
        raise ValueError("invalid block history")
    # There is no rate change on retries in Skywave. Each full slot has 19
    # blocks, with 84 data symbols per block and 10 bytes of framing.
    prefix = (trial.burst - 1) * 19
    _, slot = PACKET_PRESETS[trial.snr_db]
    remaining = size - (trial.burst - 1) * slot
    rate = {5: 1.20, 10: 2.16, 15: 2.72, 20: 5.00}[trial.snr_db]
    if not 0 < remaining <= slot:
        raise ValueError("payload does not fit final slot")
    tail = next(n for n in range(4, 20) if round(n * 84 * rate) // 8 - 10 >= remaining)
    for index, n in enumerate(blocks):
        # An optional last compatibility retry uses full slots.
        expected = tail if trial.variable_burst and index < 2 else 19
        if type(n) is not int or n != prefix + expected:
            raise ValueError("invalid slot length")
    full = _number(data, "packet_full_blocks", 19, 5 * 19 * attempts)
    saved = _number(data, "packet_saved_s", 0, .75 * attempts, False)
    if (full != trial.burst * 19 * attempts or
            not math.isclose(saved, (full - sum(blocks)) * .05, abs_tol=1e-6) or
            not math.isclose(seconds, attempts * 13/120 + sum(blocks) * .05, abs_tol=1e-5)):
        raise ValueError("inconsistent block airtime")
    return dict(packet_block_history=blocks, packet_full_blocks=full, packet_saved_s=saved)


def packet_headers(data: dict, trial: Trial, attempts: int) -> dict:
    """Keep header savings separate from final-slot shortening and session totals."""
    fields = ("combined_burst", "packet_combined_attempts", "packet_header_saved_s")
    if not trial.combined_burst and not any(k in data for k in fields):
        return {}  # Earlier Direct and Variable reports omit these counters.
    if data.get("combined_burst") is not trial.combined_burst:
        raise ValueError("unexpected header mode")
    count = _number(data, "packet_combined_attempts", 0, min(2, attempts))
    saved = _number(data, "packet_header_saved_s", 0, .38 * attempts, False)
    # A combined request spends 13/120 s on the header. The third attempt
    # always uses the ordinary 300 ms header plus an 80 ms guard interval.
    if count != (min(2, attempts) if trial.combined_burst else 0) or not math.isclose(
            saved, count * (.38 - 13/120), abs_tol=1e-6):
        raise ValueError("inconsistent header savings")
    out = dict(packet_combined_attempts=count, packet_header_saved_s=saved)
    if "packet_receipts_sent" in data:
        out["packet_receipts_sent"] = _number(data, "packet_receipts_sent", 1, attempts)
    return out


def packet_receipts(data: dict, trial: Trial, out: dict, attempts: int) -> dict:
    """Count transmitted receipts even if only a later reply reached the sender."""
    fields = ("compact_receipt", "packet_compact_acked", "packet_compact_receipts",
              "packet_receipt_saved_s", "turnaround_ms")
    modern = any(k in data for k in fields)
    if not modern and not trial.compact_receipt and trial.turnaround_ms == 550 and not trial.combined_burst:
        return {}  # Preserve legacy timings before receipt accounting.
    receipts = out.get("packet_receipts_sent", 1)
    summary = {}
    saved = 0.0
    if modern or trial.compact_receipt or trial.turnaround_ms != 550:
        if (data.get("compact_receipt") is not trial.compact_receipt
                or _number(data, "turnaround_ms", 0, 5000) != trial.turnaround_ms
                or type(data.get("packet_compact_acked")) is not bool):
            raise ValueError("unexpected receipt mode or turnaround")
        receipts = _number(data, "packet_receipts_sent", 1, attempts)
        acked = data["packet_compact_acked"]
        eligible = out.get("packet_combined_attempts", 0) if trial.compact_receipt else 0
        compact = _number(data, "packet_compact_receipts", int(acked), min(receipts, eligible))
        saved = _number(data, "packet_receipt_saved_s", 0, .30 * receipts, False)
        # A late compact receipt can arrive after a full retry was already sent.
        if (not int(not acked) <= receipts - compact <= attempts - eligible
                or not math.isclose(saved, compact * .15, abs_tol=1e-6)):
            raise ValueError("inconsistent compact receipts")
        summary.update(packet_receipts_sent=receipts, packet_compact_acked=acked,
                       packet_compact_receipts=compact, packet_receipt_saved_s=saved)
    controls = .38 * attempts - out.get("packet_header_saved_s", 0) + .30 * receipts - saved
    turns = trial.turnaround_ms / 2000 * (attempts + receipts)
    if (not math.isclose(_number(data, "control_s", 0, 86400, False), controls, abs_tol=1e-5)
            or not math.isclose(_number(data, "turnaround_s", 0, 86400, False), turns, abs_tol=1e-5)):
        raise ValueError("inconsistent header or receipt timing")
    return summary


def parse_json_trial(text: str, payload_size: int, trial: Trial) -> dict:
    """Only forward verified counters from a matching, complete simulated run."""
    data = json.loads(text)
    if (not isinstance(data, dict) or data.get("pass") is not True or data.get("channel") != "awgn"
            or data.get("packet_mode", False) is not trial.packet_mode
            or data.get("variable_burst", False) is not trial.variable_burst
            or data.get("combined_burst", False) is not trial.combined_burst
            or data.get("compact_receipt", False) is not trial.compact_receipt
            or data.get("fast_control") is not trial.fast_control or type(data.get("use_l4")) is not bool
            or (not trial.use_l4 and data["use_l4"])):
        raise ValueError("trial mode mismatch")
    if (_number(data, "app_bytes", 1, 4096) != payload_size or _number(data, "bw_hz", 1, 2800) != 2400
            or _number(data, "snr_db", 0, 20, False) != trial.snr_db
            or _number(data, "burst", 1, 5) != trial.burst):
        raise ValueError("trial input mismatch")
    path = data.get("mcs")
    if not isinstance(path, list) or not 1 <= len(path) <= 4096 or any(type(m) is not int or not 0 <= m <= 10 for m in path):
        raise ValueError("unexpected MCS")
    wire = _number(data, "wire_bytes", 1, 8192)
    if not data["use_l4"] and wire != payload_size:
        raise ValueError("raw length mismatch")
    out = {name: _number(data, name, 1, 16384) for name in ("bursts", "rx_controls")}
    out["controls"] = _number(data, "controls", 0 if trial.combined_burst else 1, 16384)
    out["fast_controls"] = _number(data, "fast_controls", 0, out["controls"] + out["rx_controls"])
    if not trial.fast_control and out["fast_controls"]:
        raise ValueError("unexpected fast control")
    if trial.packet_mode:
        attempts = _number(data, "packet_attempts", 1, 3)
        out.update(packet_headers(data, trial, attempts))
        out.update(packet_receipts(data, trial, out, attempts))
        separate = attempts - out.get("packet_combined_attempts", 0)
        fast = separate + int(not out.get("packet_compact_acked", False))
        if (data.get("packet_acked") is not True or data.get("disconnect_acked") is not False
                or out["fast_controls"] != fast or out["rx_controls"] != 1
                or out["bursts"] != attempts or out["controls"] != separate or len(path) != attempts):
            raise ValueError("unverified packet receipt")
        out.update(packet_acked=True, packet_attempts=attempts, disconnect_acked=False)
    elif data.get("disconnect_acked", True) is not True or data.get("packet_acked", False) is not False:
        raise ValueError("unverified session close")
    for k in ("seconds", "data_s", "control_s", "turnaround_s"):
        out[k] = _number(data, k, 0, 86400, False)
    if trial.packet_mode:
        out.update(packet_blocks(data, trial, payload_size, out["packet_attempts"], out["data_s"]))
    if (not out["data_s"] or not out["control_s"]
            or not math.isclose(out["seconds"], out["data_s"] + out["control_s"] + out["turnaround_s"], abs_tol=1e-5)):
        raise ValueError("airtime mismatch")
    for key, size in (("raw_bps", wire), ("effective_bps", payload_size)):
        out[key] = _number(data, key, 0, 1e6, False)
        if not math.isclose(out[key] * out["seconds"], size * 8, rel_tol=1e-6):
            raise ValueError("rate mismatch")
    return dict(out, app_bytes=payload_size, wire_bytes=wire, mcs=path, snr_db=trial.snr_db, use_l4=data["use_l4"])


def run_trial(python: Path, frame: bytes, trial: Trial) -> dict:
    with tempfile.TemporaryDirectory(prefix="signal-lab-wx2-") as folder:
        payload = Path(folder) / "packet.wx2"
        payload.write_bytes(frame)
        args = [str(python), "-I", "-B", "-m", "hf_ai_modem.cli", "loopback",
                "--snr", str(trial.snr_db), "--bw", "2400"]
        if trial.packet_mode:
            args.append("--packet")
            if trial.variable_burst:
                args.append("--variable-burst")
            if trial.combined_burst:
                args.append("--combined-burst")
            if trial.compact_receipt:
                args.append("--compact-receipt")
            if trial.turnaround_ms != 550:
                args.extend(["--turnaround-ms", str(trial.turnaround_ms)])
        else:
            args.extend(["--burst", str(trial.burst)])
        if not trial.use_l4:
            args.append("--no-l4")
        if trial.fast_control and not trial.packet_mode:
            args.append("--fast-control")
        if trial.fixed_mcs is not None:
            args.extend(["--fixed-mcs", str(trial.fixed_mcs)])

        def invoke(*flags: str):
            return subprocess.run(
                [*args, *flags, "--payload-file", str(payload)],
                stdin=subprocess.DEVNULL, capture_output=True, timeout=150, cwd=folder,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )

        result = invoke("--json")
        # v0.2 reports an argument error before starting the trial. Never
        # repeat a timed-out, malformed or unsuccessful round trip.
        argument_error = result.returncode == 2 and b"unrecognized arguments:" in result.stderr
        if argument_error and trial.turnaround_ms != 550 and b"--turnaround-ms" in result.stderr:
            raise HTTPException(422, "Custom turnaround needs Fireball with --turnaround-ms. Try the 550 ms default.")
        if argument_error and trial.compact_receipt:
            raise HTTPException(422, "Compact receipt needs Fireball with --compact-receipt. Try Combined burst.")
        if argument_error and trial.combined_burst:
            raise HTTPException(422, "Combined burst needs Fireball with --combined-burst. Try Variable burst.")
        if argument_error and trial.variable_burst:
            raise HTTPException(422, "Variable burst needs Fireball with --packet --variable-burst --json. Try Full slots.")
        if argument_error and trial.packet_mode:
            raise HTTPException(422, "Direct packet needs a Fireball CLI with loopback --packet and --json.")
        if argument_error and trial.fast_control:
            raise HTTPException(422, "Fast control needs a Fireball CLI with --fast-control and --json. Choose Standard for v0.2.")
        legacy = argument_error and b"--json" in result.stderr
        if legacy:
            result = invoke()
    if result.returncode != 0:
        raise ValueError("trial failed")
    text = result.stdout.decode("utf-8", errors="replace")
    if legacy:
        data = parse_pass(text, len(frame), trial.snr_db)
        if not trial.use_l4 and data["wire_bytes"] != len(frame):
            raise ValueError("raw length mismatch")
        # Legacy text gives no confirmation that L4 model weights were present.
        data["use_l4"] = None if trial.use_l4 else False
    else:
        data = parse_json_trial(text, len(frame), trial)
    if trial.fixed_mcs is not None and any(m != trial.fixed_mcs for m in data["mcs"]):
        raise HTTPException(502, "The recorded MCS path differs from the fixed setting. Try adaptive mode.")
    return dict(data, fixed_mcs=trial.fixed_mcs, packet_mode=trial.packet_mode,
                variable_burst=trial.variable_burst, combined_burst=trial.combined_burst,
                compact_receipt=trial.compact_receipt, turnaround_ms=trial.turnaround_ms)


@router.post("/loopback")
def loopback(trial: Trial) -> dict:
    python = Path(os.getenv("HF_FIREBALL_PYTHON", ""))
    if not python.is_absolute() or not python.is_file():
        raise HTTPException(503, "Set HF_FIREBALL_PYTHON to the Fireball environment’s Python executable and restart Skywave.")
    try:
        frame = validated_frame(trial.wire_b64)
    except (ValueError, TypeError, IndexError, OverflowError) as exc:
        raise HTTPException(422, "Choose a valid WX2 frame with a matching CRC.") from exc
    trial = check_trial(trial, len(frame))
    if not _busy.acquire(blocking=False):
        raise HTTPException(409, "A loopback is still running. Try again after it finishes.")
    try:
        return {**run_trial(python, frame, trial), "burst": trial.burst,
                "fast_control": trial.fast_control, "requested_l4": trial.use_l4}
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(504, "The trial exceeded 150 seconds. Try a higher SNR.") from exc
    except (OSError, ValueError, RecursionError) as exc:
        if trial.packet_mode:
            raise HTTPException(502, "No verified Direct packet receipt. Check the Fireball build or try Connected.") from exc
        raise HTTPException(502, "No verified round trip. Check the Fireball installation or try a higher SNR.") from exc
    finally:
        _busy.release()
