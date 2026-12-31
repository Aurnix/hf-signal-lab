"""Unattended Fireball Sync via explicit two-way file drops. No sockets or RF."""

from __future__ import annotations

import argparse
from contextlib import closing
from dataclasses import dataclass
import hashlib
import heapq
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import tempfile
import time
from uuid import uuid4

from .bundle import MAX_BUNDLE, MIN_BUNDLE, _DATA, _parse, export_bundle, import_bundle, inspect_bundle
from .exchange import subscriptions
from .store import Store, station_file
from .wire import callsign


def _name(call: str) -> str:
    # Underscore cannot occur in a valid callsign, so portable suffixes are
    # unambiguous. Every on-disk component also has a non-reserved prefix.
    return callsign(call).replace("/", "_")


def _linked(st: os.stat_result) -> bool:
    return stat.S_ISLNK(st.st_mode) or bool(
        getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _directory(root: Path, *parts: str) -> Path:
    path = root
    for part in parts:
        path /= part
        path.mkdir(mode=0o700, exist_ok=True)
        st = path.lstat()
        if _linked(st) or not stat.S_ISDIR(st.st_mode):
            raise OSError(f"Unsafe spool directory: {path}")
    return path


def _regular(path: Path) -> os.stat_result:
    st = path.lstat()
    if _linked(st) or not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        raise OSError(f"Expected a plain, unlinked file: {path}")
    return st


def _private_database(path: Path) -> None:
    for suffix in ("", "-wal", "-shm", "-journal"):
        try:
            _regular(path.with_name(path.name + suffix))
        except FileNotFoundError:
            pass


def _unchanged(before: os.stat_result, after: os.stat_result) -> None:
    if (not os.path.samestat(before, after) or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns):
        raise OSError("Bundle changed during processing. Publish by atomic rename.")


def _read(path: Path, st: os.stat_result) -> bytes:
    if st.st_size > MAX_BUNDLE:
        raise ValueError("Bundle exceeds 2 MiB")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        _unchanged(st, os.fstat(stream.fileno()))
        data = stream.read(MAX_BUNDLE + 1)
        _unchanged(st, os.fstat(stream.fileno()))
    if len(data) != st.st_size:
        raise OSError("Incomplete bundle read")
    return data


def _publish(path: Path, data: bytes) -> bool:
    """An existing copy is already waiting for the recipient."""
    try:
        st = _regular(path)
    except FileNotFoundError:
        pass
    else:
        if _read(path, st) != data:
            raise OSError("Different file occupies the outgoing bundle name")
        return False
    # Keep the temporary file on the same volume as the final name. Consumers
    # ignore .part files, including ones left by an interrupted process.
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".send-", suffix=".part")
    tmp = Path(name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)
    return True


@dataclass(frozen=True)
class Drop:
    inbox: Path
    outbox: Path
    quarantine: Path


def _state_path(root: Path, call: str) -> Path:
    return root / ("node-" + _name(call) + ".sqlite3")


def last_status(root: Path, call: str) -> dict:
    """Return only the last completed poll. Never open or initialize a station."""
    path = _state_path(root.resolve(), call)
    _regular(path)
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        row = db.execute("SELECT report FROM health WHERE id=1").fetchone()
        if row is None:
            raise ValueError("No completed node poll")
        return json.loads(row[0])


class Node:
    """One station, one explicitly selected set of peers, one shared spool."""

    def __init__(self, store: Store, peers, *, spool: Path | None = None, topics=(),
                 max_bytes: int = 256 * 1024, retry_after: int = 300):
        if isinstance(peers, str) or isinstance(topics, str):
            raise ValueError("Use a collection of peers and topics")
        self.store = store
        self.peers = sorted(set(map(callsign, peers)))
        if not self.peers or store.call in self.peers:
            raise ValueError("Choose at least one other station as a peer")
        self.topics = sorted(set(topics))
        if any(not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}/[a-z0-9][a-z0-9_-]{0,31}", t)
               for t in self.topics):
            raise ValueError("Use community/channel for every topic")
        if type(max_bytes) is not int or not MIN_BUNDLE <= max_bytes <= MAX_BUNDLE:
            raise ValueError("Choose a bundle size from 1 KiB to 2 MiB")
        if type(retry_after) is not int or retry_after < 1:
            raise ValueError("Choose a positive retry delay in seconds")
        self.max_bytes = max_bytes
        self.retry_after = retry_after
        root = store.path.parent.resolve()
        self.state = _state_path(root, store.call)
        self.spool = Path(os.path.abspath(Path(spool).expanduser())) if spool is not None else root / "spool"

    def drop(self, peer: str) -> Drop:
        peer = callsign(peer)
        if peer not in self.peers:
            raise ValueError("Not an allowed peer")
        a, b = _name(self.store.call), _name(peer)
        if self.spool.resolve() != self.spool:
            raise OSError("Choose a plain spool directory without links")
        self.spool.mkdir(mode=0o700, parents=True, exist_ok=True)
        if _linked(self.spool.lstat()):
            raise OSError("Choose a plain spool directory without links")
        return Drop(_directory(self.spool, "to-" + a, "from-" + b),
                    _directory(self.spool, "to-" + b, "from-" + a),
                    _directory(self.spool, "to-" + a, "quarantine-" + b))

    def _incoming(self, peer, drop, report, topics, relay):
        """Only consume complete regular *.fbn files directly inside this peer's inbox."""
        def candidates():
            for path in drop.inbox.iterdir():
                if path.name.startswith(".") or path.suffix.lower() != ".fbn":
                    continue
                try:
                    st = _regular(path)
                except FileNotFoundError:
                    continue
                except OSError:
                    report["skipped"] += 1
                    continue
                yield st.st_mtime_ns, path.name, path, st

        # Bound work per peer. A bad drop cannot starve unrelated stations.
        for _, _, path, before in heapq.nsmallest(64, candidates()):
            try:
                raw = _read(path, before)
                info = inspect_bundle(raw)
                result = import_bundle(self.store, raw, peer=peer, allowed_topics=topics, allow_relay=relay, link="courier")
                for key in ("received", "acked", "relayed", "receipts", "duplicates"):
                    report[key] += result[key]
                report["chunks"] += info["chunks"]
                for key in ("partial_files", "partial_bytes", "partial_total_bytes"):
                    report[key] = result[key]
                if result["errors"]:
                    # Some siblings may already be committed. Retain the source for review.
                    raise ValueError(result["errors"][0])
            except ValueError as exc:
                _unchanged(before, _regular(path))
                target = drop.quarantine / (uuid4().hex[:24] + ".fbn")
                os.replace(path, target)
                report["quarantined"] += 1
                report["rejected"].append({"file": target.name, "reason": str(exc)})
            else:
                # Import committed. If interrupted here, bundle-level dedup handles replay.
                _unchanged(before, _regular(path))
                path.unlink()
                report["consumed"] += 1

    def _waiting(self, db, peer, drop, now, report):
        """Exclude exactly the unconfirmed ranges already offered by this courier."""
        with self.store.transaction(write=False) as con:
            active = {r["id"]: r for r in con.execute("""
                SELECT id,ticket,progress,offered,total FROM bundle_tx
                WHERE peer=? AND expires>?""", (peer, now))}
        waiting = set()
        partials = 0
        checked = {}
        for ident, ticket, start, digest, stamp, folder in db.execute("""
                SELECT id,ticket,start,digest,stamp,folder FROM pending WHERE peer=?""", (peer,)).fetchall():
            tx = active.get(ident)
            if (not tx or tx["ticket"] != ticket or tx["progress"] != start
                    or folder != str(drop.outbox)):
                # A verified prefix, a completed handoff, or an explicit
                # requeue must allow the next range through immediately.
                db.execute("DELETE FROM pending WHERE peer=? AND id=?", (peer, ident))
                continue
            if not 0 <= now - stamp < self.retry_after:
                # Only check files we published. A missing copy is eligible
                # for retry, an uncollected copy is left entirely untouched.
                if digest not in checked:
                    path = drop.outbox / (digest[:24] + ".fbn")
                    try:
                        raw = _read(path, _regular(path))
                        if hashlib.sha256(raw).hexdigest() != digest:
                            raise OSError("Different file occupies the outgoing bundle name")
                    except FileNotFoundError:
                        checked[digest] = False
                    except OSError as exc:
                        report["errors"].append(str(exc))
                        checked[digest] = None
                    else:
                        checked[digest] = True
                if checked[digest] is False:
                    db.execute("DELETE FROM pending WHERE peer=? AND id=?", (peer, ident))
                    continue
                if checked[digest]:
                    db.execute("UPDATE pending SET stamp=? WHERE peer=? AND id=?", (now, peer, ident))
            waiting.add(ident)
            partials += int(tx["offered"] < tx["total"])
        return waiting, partials

    def _outgoing(self, db, peer, drop, report, topics, now):
        waiting, partials = self._waiting(db, peer, drop, now, report)
        report["waiting"] = len(waiting)

        def publish(raw):
            # Bundle progress and ACK state only commit if publication succeeds.
            records = _parse(raw)[2]
            if not records:
                return
            digest = hashlib.sha256(raw).hexdigest()
            sent = _publish(drop.outbox / (digest[:24] + ".fbn"), raw)
            chunks = [r for r in records if r.kind == _DATA]
            db.executemany("INSERT OR REPLACE INTO pending VALUES(?,?,?,?,?,?,?)", (
                (peer, r.ident, r.ticket, r.offset, digest, now, str(drop.outbox)) for r in chunks))
            report["waiting"] += len(chunks)
            if sent:
                report.update(published=1, wire_bytes=len(raw), offered_chunks=len(chunks),
                              offered_acks=len(records) - len(chunks))

        # Limit the backlog of ordinary DATA, especially large partial files.
        # Never withhold feedback needed to make progress in the other direction.
        export_bundle(self.store, peer, topics=topics, max_bytes=self.max_bytes,
                      skip_ids=waiting, publish=publish, receipts_only=len(waiting) >= 64 or partials >= 4)

    def poll(self) -> dict:
        now = self.store.now()
        topics = sorted(set(self.topics) & subscriptions(self.store))
        with self.store.transaction(write=False) as con:
            relay = bool(con.execute("SELECT relay FROM station").fetchone()[0])
        status = dict(schema="fireball.node.v1", station=self.store.call, time=now,
                      spool=str(self.spool), relay=relay, topics=topics, peers={}, ok=True)
        _private_database(self.state)
        # Serialize publishers independently of the station DB. Web and CLI users
        # can still queue mail while a courier folder is being scanned.
        with closing(sqlite3.connect(self.state, timeout=2)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""CREATE TABLE IF NOT EXISTS pending(
                peer TEXT,id TEXT,ticket BLOB,start INTEGER,digest TEXT,stamp INTEGER,folder TEXT,
                PRIMARY KEY(peer,id))""")
            db.execute("CREATE TABLE IF NOT EXISTS health(id INTEGER PRIMARY KEY,report TEXT)")
            for peer in self.peers:
                report = dict(consumed=0, published=0, wire_bytes=0, received=0, acked=0, relayed=0,
                              receipts=0, duplicates=0, chunks=0, waiting=0, skipped=0,
                              quarantined=0, rejected=[], errors=[])
                status["peers"][peer] = report
                try:
                    self._incoming(peer, self.drop(peer), report, topics, relay)
                except (OSError, sqlite3.Error, ValueError) as exc:
                    report["errors"].append(str(exc))
            # All peers ingest first, so transit mail can move on in this poll
            # regardless of the order of --peer arguments.
            for peer, report in status["peers"].items():
                try:
                    self._outgoing(db, peer, self.drop(peer), report, topics, now)
                except (OSError, sqlite3.Error, ValueError) as exc:
                    report["errors"].append(str(exc))
                if report["quarantined"] or report["errors"] or report["skipped"]:
                    status["ok"] = False
            db.execute("INSERT OR REPLACE INTO health VALUES(1,?)", (json.dumps(status),))
        return status


def _print(status, machine):
    if machine:
        print(json.dumps(status, separators=(",", ":")), flush=True)
        return
    print(f"{status['station']}  {status['time']}  {'OK' if status['ok'] else 'CHECK'}  {status['spool']}")
    for peer, r in status["peers"].items():
        print(f"  {peer}  bundles in {r['consumed']} out {r['published']}  messages {r['received']}  "
              f"relayed {r['relayed']}  receipts {r['receipts']}  waiting {r.get('waiting', 0)}  "
              f"skipped {r['skipped']}  rejected {r['quarantined']}")
        for reason in r["errors"]:
            print(f"    {reason}")
        for item in r["rejected"]:
            print(f"    {item['file']}  {item['reason']}")
    sys.stdout.flush()


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", type=Path, required=True, help="Private station database directory")
    p.add_argument("--station", "--call", type=callsign, required=True, help="This station's callsign")
    p.add_argument("--spool", type=Path, help="Shared drop directory (default ROOT/spool)")
    p.add_argument("--peer", type=callsign, action="append", default=[], help="Allow this peer, repeat as needed")
    p.add_argument("--topic", action="append", default=[], help="Share this joined topic with allowed peers")
    p.add_argument("--max-bytes", type=int, default=262144, help="Outgoing bundle budget, 1024..2097152")
    p.add_argument("--interval", type=float, default=5, help="Seconds between polls (minimum 0.5)")
    p.add_argument("--retry-after", type=int, default=300, help="Seconds before retrying a missing data bundle")
    p.add_argument("--json", action="store_true", help="Write one JSON status per poll")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="Process one poll and exit")
    mode.add_argument("--status", action="store_true", help="Read the last completed poll without running a worker")
    args = p.parse_args(argv)
    root = args.root.expanduser().resolve()
    try:
        if args.status:
            status = last_status(root, args.station)
            _print(status, args.json)
            return 0 if status["ok"] else 1
        if not args.peer or args.station in args.peer:
            p.error("Provide at least one --peer different from --station")
        if not math.isfinite(args.interval) or not .5 <= args.interval <= 86400:
            p.error("--interval must be between 0.5 and 86400 seconds")
        _private_database(station_file(root, args.station))
        node = Node(Store.at(root, args.station), args.peer, spool=args.spool, topics=args.topic,
                    max_bytes=args.max_bytes, retry_after=args.retry_after)
        while True:
            try:
                status = node.poll()
                _print(status, args.json)
                if args.once:
                    return 0 if status["ok"] else 1
            except (OSError, sqlite3.OperationalError) as exc:
                if args.once:
                    raise
                # A locked station or disconnected volume can recover without
                # restarting the worker. Leave its last successful poll intact.
                print(json.dumps({"ok": False, "error": str(exc)}) if args.json else str(exc),
                      file=sys.stderr, flush=True)
            time.sleep(args.interval)
    except KeyboardInterrupt:
        return 0
    except (OSError, ValueError, sqlite3.Error) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}) if args.json else str(exc),
              file=sys.stderr, flush=True)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
