"""Loopback-only station API. Only explicit mailbox polls can contact a configured IP node."""
from __future__ import annotations

import base64
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from ..vendor.fireball_network.airtime import estimate
from ..vendor.fireball_network.batch import sync_batch
from ..vendor.fireball_network.exchange import sync
from ..vendor.fireball_network.store import Conflict, Store, compose, station_file, stations
from ..vendor.fireball_network.wire import callsign, encode
from . import config_store
from .fireball import _busy
from .mail_bridge import build_eml, parse_eml
from .network_node import node_status

ROOT = config_store.CONFIG_DIR / "network"
# None for a real station. Only the dedicated practice process changes this.
PRACTICE_HUB: bool | None = None
_MAX_REQUEST = 3 * 1024 * 1024
_WIDTHS = {"25k": 25000, "100k": 100000, "250k": 250000, "500k": 500000, "1m": 1000000, "2m": 2000000}


def _local(request: Request, response: Response) -> None:
    host = request.headers.get("host", "").lower()
    site = request.headers.get("sec-fetch-site")
    header = request.headers.get("x-signal-lab") == "network"
    if (not request.client or request.client.host not in ("127.0.0.1", "::1")
            or not re.fullmatch(r"(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?", host)
            or request.headers.get("origin") not in (None, f"{request.url.scheme}://{host}")
            or site not in (None, "same-origin")
            or not (header or (request.method == "GET" and site == "same-origin"))):
        raise HTTPException(403, "Open Skywave on localhost to access your station.")
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(prefix="/api/network", dependencies=[Depends(_local)])


async def _body(request: Request) -> dict:
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise HTTPException(415, "Expected JSON")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > _MAX_REQUEST:
            raise HTTPException(413, "Station request exceeds 3 MiB.")
        body.extend(chunk)
    try:
        data = json.loads(body)
        if not isinstance(data, dict):
            raise ValueError()
        return data
    except (ValueError, RecursionError) as exc:
        raise HTTPException(422, "Expected a JSON object.") from exc


def _profile(call, *, create=False) -> Store:
    call = callsign(call)
    if not create and not station_file(ROOT, call).is_file():
        raise HTTPException(404, "Create this station profile first.")
    return Store.at(ROOT, call)


def _modem() -> Path | None:
    path = Path(os.getenv("HF_FIREBALL_PYTHON", ""))
    return path if path.is_absolute() and path.is_file() else None


def _invoke(python: Path, module: str, args: list[str], raw: bytes = b"") -> dict:
    with tempfile.TemporaryDirectory(prefix="skywave-link-") as folder:
        try:
            result = subprocess.run(
                [str(python), "-I", "-m", module, *args], input=raw,
                capture_output=True, cwd=folder, timeout=150,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                env={**os.environ, "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"})
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("Modem trial timed out. Try a smaller message.") from exc
        except OSError as exc:
            raise RuntimeError("Unable to start the configured Fireball Python.") from exc
    if result.returncode or len(result.stdout) > 2 * 1024 * 1024:
        raise RuntimeError("Fireball could not complete the trial. Check the build and link settings.")
    try:
        data = json.loads(result.stdout)
        if not isinstance(data, dict):
            raise ValueError()
    except (ValueError, RecursionError) as exc:
        raise RuntimeError("Unexpected Fireball response.") from exc
    return data


def _transport(python: Path, snr: int, turn: int, *, profile=None, channel="awgn", bundle=False):
    def transmit(raw: bytes, sender: str, peer: str) -> tuple[bytes, dict]:
        if profile:
            data = _invoke(python, "hf_ai_modem.network.wide", [
                "--stdin", "--json", "--sender="+sender, "--peer="+peer, "--profile", profile,
                "--snr", str(snr), "--channel", channel], raw)
        else:
            data = _invoke(python, "hf_ai_modem.network", [
                "trial-bundle" if bundle else "trial", "--snr", str(snr),
                "--turnaround-ms", str(turn), "--", sender, peer], raw)
        try:
            recovered = base64.b64decode(data["received"], validate=True)
            stats = data["stats"]
            if profile:
                # FQ/1 adds 19 bytes per fragment only for transfers over
                # one 65,536-byte IQ payload. Verify the full plan independently.
                count = 1 if len(raw) <= 65536 else math.ceil(len(raw) / (65536 - 19))
                overhead = 0 if count == 1 else count * 19
                plan = dict(snr_db=snr, profile=profile, channel=channel, chunks=count,
                            attempts=count, wire_bytes=len(raw), transport_bytes=len(raw) + overhead,
                            sender=sender, peer=peer, occupied_hz=_WIDTHS[profile],
                            sample_rate_hz=_WIDTHS[profile]*256//200)
                if (stats["mcs"] not in ("qpsk", "16qam", "64qam") or stats["crc_ok"] is not True
                        or type(stats["samples"]) is not int or stats["samples"] <= 0
                        or not math.isclose(stats["seconds"], stats["samples"] / plan["sample_rate_hz"])):
                    raise ValueError()
            else:
                plan = estimate(len(raw), snr_db=snr, turnaround_ms=turn)
                del plan["blocks"], plan["seconds"]
                plan["transport_bytes"] = len(raw) + (19 * plan["chunks"] if plan["chunks"] > 1 else 0)
            if (not isinstance(stats, dict) or stats.get("verified") is not True
                    or recovered != raw or any(stats[k] != plan[k] for k in plan)
                    or type(stats["seconds"]) not in (int, float) or not math.isfinite(stats["seconds"])
                    or not 0 < stats["seconds"] <= 1e6
                    or type(stats["chunks"]) is not int or type(stats["attempts"]) is not int
                    or not stats["chunks"] <= stats["attempts"] <= 5000):
                raise ValueError()
        except (KeyError, ValueError, TypeError, OverflowError) as exc:
            raise ValueError("Modem did not verify the complete envelope.") from exc
        return recovered, stats
    return transmit


def _exchange(store, peer, mode, snr, turn, profile, channel, batch, rounds=2):
    from ..vendor.fireball_network.plan import sync_options
    options = sync_options("hf" if mode == "resume" else mode,
                           snr_db=snr, turnaround_ms=turn, batch=batch)
    if mode == "resume" and (type(rounds) is not int or not 1 <= rounds <= 4):
        raise ValueError("Choose 1 to 4 rounds per HF session.")
    if mode == "local":
        return sync(store, peer, **options)
    if mode == "wideband":
        if (profile not in _WIDTHS or channel not in ("awgn", "multipath")
                or type(snr) is not int or snr not in (10, 20, 30)):
            raise ValueError("Choose a wideband profile, channel and SNR")
    python = _modem()
    if not python:
        raise HTTPException(503, "Set HF_FIREBALL_PYTHON and restart Skywave to use the modem.")
    if not _busy.acquire(blocking=False):
        raise HTTPException(409, "A modem trial is already running.")
    try:
        if mode == "resume":
            from ..vendor.fireball_network.resume import resume
            return resume(store, peer, transport=_transport(python, snr, turn, bundle=True),
                          snr_db=snr, turnaround_ms=turn, rounds=rounds)
        # The aggregate budget includes both directions, including receipts.
        wide = mode == "wideband"
        transport = _transport(python, snr, turn, profile=profile if wide else None, channel=channel)
        run = sync_batch if "packet_bytes" in options else sync
        return run(store, peer, transport=transport, link=mode, **options)
    finally:
        _busy.release()


def _speed(data):
    snr, channel = data.get("snr_db", 20), data.get("channel", "awgn")
    size, offset = data.get("size", 8192), data.get("offset", 0)
    if (type(snr) is not int or snr not in (0, 5, 10, 15, 20, 25, 30)
            or channel not in ("awgn", "multipath") or type(size) is not int
            or size not in (128, 1024, 8192, 32768, 65536)
            or type(offset) is not int or not -500 <= offset <= 500):
        raise ValueError("Choose a supported bandwidth trial")
    python = _modem()
    if not python:
        raise HTTPException(503, "Configure HF_FIREBALL_PYTHON to run the wideband modem.")
    if not _busy.acquire(blocking=False):
        raise HTTPException(409, "A modem trial is already running.")
    try:
        result = _invoke(python, "hf_ai_modem.wideband", [
            "--json", "--profile", "all", "--snr", str(snr), "--payload-bytes", str(size),
            "--channel", channel, "--cfo-hz", str(offset)])
        rows = result["rows"]
        if (result["schema"] != "fireball.wideband.v1" or result["payload_bytes"] != size
                or not isinstance(rows, list) or len(rows) != len(_WIDTHS)):
            raise ValueError()
        for profile, row in zip(_WIDTHS, rows):
            fields = ("seconds", "samples", "sample_rate_hz", "overhead_pct", "net_bps",
                      "bytes_per_second", "occupied_99_hz")
            if (not isinstance(row, dict) or row["profile"] != profile
                    or row["occupied_hz"] != _WIDTHS[profile] or row["snr_db"] != snr
                    or row["payload_bytes"] != size or row["channel"] != channel or row["cfo_hz"] != offset
                    or any(type(row[k]) not in (float, int) or not math.isfinite(row[k]) for k in fields)
                    or not 0 < row["seconds"] < 1000 or row["sample_rate_hz"] <= 0
                    or not math.isclose(row["seconds"], row["samples"]/row["sample_rate_hz"])
                    or type(row["verified"]) is not bool or (row["verified"] and row["crc_ok"] is not True)
                    or not math.isclose(row["net_bps"], 8 * size / row["seconds"] if row["verified"] else 0)
                    or not math.isclose(row["net_bps"], row["bytes_per_second"] * 8)):
                raise ValueError()
        return result
    except (KeyError, TypeError, ValueError, OverflowError, RuntimeError) as exc:
        raise HTTPException(502, "No valid wideband trial. Check the configured Fireball build.") from exc
    finally:
        _busy.release()


def _id(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{32}", value):
        raise ValueError("Invalid message ID")
    return value


def _run(data: dict):
    op = data.get("op")
    if op == "desk":
        if data != {"op": "desk", "station": ""}:
            raise ValueError("Desk settings require an empty station.")
        if PRACTICE_HUB is not None:
            return dict(callsign="FIELD1", units="imperial", practice=True, hub=PRACTICE_HUB)
        # load_config writes defaults on first use. Opening a desk alone
        # must not create the full weather app's config or a station profile.
        try:
            cfg = json.loads(config_store.CONFIG_PATH.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError, RecursionError):
            cfg = {}
        if not isinstance(cfg, dict):
            cfg = {}
        try:
            call = callsign(cfg.get("callsign"))
        except ValueError:
            call = ""
        units = cfg.get("units")
        return dict(callsign=call, units=units if config_store.valid_units(units) else "imperial",
                    practice=False, hub=False)
    if op == "profiles":
        return dict(profiles=stations(ROOT), modem=bool(_modem()))
    if op == "unread" and not station_file(ROOT, data.get("station")).is_file():
        return {"mail": 0, "channels": 0}
    if op == "node_status":
        call = callsign(data.get("station"))
        if not station_file(ROOT, call).is_file():
            raise HTTPException(404, "Create this station profile first.")
        return node_status(ROOT, call)
    if op == "mailbox_link_stop":
        # A stop request must never wait for Store.at to acquire a write lock
        # behind an in-flight import. The station path is derived locally.
        from .network_mailbox import mailbox_link_stop
        if set(data) != {"op", "station", "peer", "session"}:
            raise ValueError("Expected a configured mailbox selection only.")
        call = callsign(data["station"])
        return mailbox_link_stop(call, station_file(ROOT, call), callsign(data["peer"]), session=data["session"])
    store = _profile(data.get("station"), create=op == "open")
    if op == "unread":
        return store.unread()
    if op in ("open", "state"):
        return dict(station=store.snapshot(data.get("since")), profiles=stations(ROOT), modem=bool(_modem()))
    if op == "queue":
        return store.queue(data["input"], ident=_id(data["id"]), draft_id=data.get("draft_id"),
                           draft_version=data.get("draft_version"))
    if op == "save":
        return store.save_draft(data["id"], data["input"], data.get("version"))
    if op == "delete":
        store.delete_draft(data["id"], data.get("version"))
    elif op == "contact":
        store.contact(data["call"], data["name"], data.get("note", ""))
    elif op == "topic":
        store.topic(data["topic"], join=data["join"], description=data.get("description"))
    elif op == "flag":
        store.flag(data["ids"], data["flags"])
    elif op == "retry":
        store.retry(_id(data["id"]))
    elif op == "configure":
        store.configure(relay=data.get("relay"), destination=data.get("destination"), via=data.get("via"))
    elif op == "estimate":
        raw = encode(compose(store.call, data["input"], now=store.now()))
        return estimate(len(raw), snr_db=data.get("snr_db", 20), turnaround_ms=data.get("turnaround_ms", 550))
    elif op == "preview":
        from ..vendor.fireball_network.plan import preview
        return preview(store, _profile(data["peer"]), mode=data["mode"],
                       snr_db=data.get("snr_db", 20), turnaround_ms=data.get("turnaround_ms", 550),
                       batch=data.get("batch", True))
    elif op == "progress":
        from ..vendor.fireball_network.resume import progress
        return progress(store, callsign(data["peer"]))
    elif op in ("mailbox_peers", "mailbox_preview", "mailbox_poll",
                "mailbox_link_start", "mailbox_link_poll"):
        from .network_mailbox import (mailbox_link_poll, mailbox_link_start,
                                      mailbox_peers, mailbox_poll, mailbox_preview)
        fields = {"op", "station"}
        if op != "mailbox_peers":
            fields.add("peer")
        if op in ("mailbox_poll", "mailbox_link_start"):
            fields.update(("review", "revision", "confirmation"))
        if op == "mailbox_link_poll":
            fields.add("session")
        if set(data) != fields:
            raise ValueError("Expected a configured mailbox selection only.")
        try:
            if op == "mailbox_peers":
                return mailbox_peers(store)
            peer = callsign(data["peer"])
            if op == "mailbox_preview":
                return mailbox_preview(store, peer)
            if op == "mailbox_link_poll":
                return mailbox_link_poll(store, peer, session=data["session"])
            action = mailbox_link_start if op == "mailbox_link_start" else mailbox_poll
            return action(store, peer, review=data["review"], revision=data["revision"],
                          confirmation=data["confirmation"])
        except RuntimeError as exc:
            raise HTTPException(503, str(exc)) from exc
    elif op == "sync":
        return _exchange(store, _profile(data["peer"]), data["mode"],
                         data.get("snr_db", 20), data.get("turnaround_ms", 550),
                         data.get("profile", "1m"), data.get("channel", "awgn"), data.get("batch", True),
                         data.get("rounds", 2))
    elif op == "speed":
        return _speed(data)
    elif op == "parse_eml":
        return parse_eml(base64.b64decode(data["data"], validate=True))
    elif op == "build_eml":
        return {"data": base64.b64encode(build_eml(data["sender"], data["input"])).decode("ascii")}
    elif op in ("export", "import", "inspect"):
        from ..vendor.fireball_network.bundle import export_bundle, import_bundle, inspect_bundle
        if op == "export":
            topics = data.get("topics", [])
            if not isinstance(topics, list) or not all(isinstance(t, str) for t in topics):
                raise ValueError("Choose channels to share")
            raw = export_bundle(store, callsign(data["peer"]), topics=topics,
                                max_bytes=data.get("max_bytes", 262144))
            return dict(info=inspect_bundle(raw), data=base64.b64encode(raw).decode("ascii"))
        raw = base64.b64decode(data["data"], validate=True)
        if op == "inspect":
            return inspect_bundle(raw)
        return import_bundle(store, raw, peer=callsign(data["peer"]))
    else:
        raise ValueError("Unknown station operation")
    return None


@router.post("/station")
def station(data: dict = Depends(_body)) -> dict:
    try:
        return {"result": _run(data)}
    except Conflict as exc:
        raise HTTPException(409, str(exc)) from exc
    except UnicodeError as exc:
        raise HTTPException(422, "Use valid Unicode text and attachment data.") from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (KeyError, TypeError, IndexError, OverflowError, sqlite3.ProgrammingError) as exc:
        raise HTTPException(422, "Invalid station operation fields.") from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "Station storage is unavailable. Check disk space and retry.") from exc


@router.get("/attachment")
def attachment(station: str, id: str, index: int) -> Response:
    try:
        item = _profile(station).attachment(_id(id), index)
    except ValueError as exc:
        raise HTTPException(404, "Attachment not found.") from exc
    return Response(content=item.data, media_type="application/octet-stream", headers={
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "attachment; filename*=UTF-8''" + quote(item.name, safe=""),
        "Content-Security-Policy": "default-src 'none'; sandbox",
    })
