"""Read a local worker's most recent completed pass. Never start a worker."""

from __future__ import annotations

from pathlib import Path
import sqlite3

from ..vendor.fireball_network.node import last_status
from ..vendor.fireball_network.wire import callsign

_COUNTERS = ("consumed", "published", "wire_bytes", "received", "acked", "receipts",
             "relayed", "duplicates", "skipped", "quarantined")


def _counter(value, maximum: int = 2**31 - 1) -> int:
    if type(value) is not int or not 0 <= value <= maximum:
        raise ValueError("Invalid node counter")
    return value


def _validated(report: dict, call: str) -> dict:
    if (not isinstance(report, dict) or report.get("schema") != "fireball.node.v1"
            or report.get("station") != call or not isinstance(report.get("peers"), dict)
            or not report["peers"] or type(report.get("ok")) is not bool):
        raise ValueError("Invalid node report")

    stamp = _counter(report.get("time"), 253402300799)  # UTC through year 9999
    peers = []
    for peer, data in report["peers"].items():
        if callsign(peer) != peer or peer == call or not isinstance(data, dict):
            raise ValueError("Invalid node peer")
        counts = {key: _counter(data.get(key)) for key in _COUNTERS}
        errors = data.get("errors")
        if (not isinstance(errors, list) or not all(isinstance(e, str) for e in errors)
                or counts["consumed"] + counts["quarantined"] > 64 or counts["published"] > 1
                or counts["wire_bytes"] > 2097152 or bool(counts["wire_bytes"]) != bool(counts["published"])):
            raise ValueError("Invalid node activity")
        # Errors, rejected names, spool paths and topic names are private. Derive
        # a count only. The operator's terminal has the full diagnostic text.
        peers.append(dict(call=peer, errors=len(errors), **counts))

    problems = any(p["errors"] or p["skipped"] or p["quarantined"] for p in peers)
    if report["ok"] != (not problems):
        raise ValueError("Inconsistent node health")
    peers.sort(key=lambda p: (not (p["errors"] or p["skipped"] or p["quarantined"]), p["call"]))
    return dict(state="ready", time=stamp, peers=peers)


def node_status(root: Path, call: str) -> dict:
    """Read only this profile's health snapshot and expose a fixed public subset."""
    call = callsign(call)
    try:
        report = last_status(root, call)
    except FileNotFoundError:
        return {"state": "missing"}
    except RecursionError:
        return {"state": "invalid"}
    except (OSError, sqlite3.Error, RuntimeError):
        return {"state": "unavailable"}
    except (ValueError, TypeError) as exc:
        return {"state": "missing" if str(exc) == "No completed node poll" else "invalid"}
    try:
        return _validated(report, call)
    except ValueError:
        return {"state": "invalid"}
