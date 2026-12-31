"""Persistent Fireball Network station. Local storage is deliberately per callsign."""
from __future__ import annotations

import base64
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import time

from .wire import Attachment, Envelope, callsign, decode, encode, new_id


class Conflict(ValueError):
    """A stale or conflicting local write. Do not silently overwrite a newer edit."""


_TOPIC = re.compile(r"[a-z0-9][a-z0-9_-]{0,31}/[a-z0-9][a-z0-9_-]{0,31}")
_DRAFT_ID = re.compile(r"[A-Za-z0-9._:/-]{1,120}")
_FIELDS = {"kind", "to", "topic", "parent", "subject", "body", "priority", "files", "ttl_days", "hop_limit"}
_FLAGS = frozenset({"read", "starred", "archived", "trashed"})
_SCHEMA = """
CREATE TABLE IF NOT EXISTS station (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), callsign TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0, relay INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS contacts (
    call TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
    last_heard INTEGER, saved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS topics (
    topic TEXT PRIMARY KEY, description TEXT NOT NULL, joined INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL, version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS routes (destination TEXT PRIMARY KEY, via TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, sender TEXT NOT NULL, dest TEXT NOT NULL,
    topic TEXT NOT NULL, parent TEXT NOT NULL, priority INTEGER NOT NULL,
    created INTEGER NOT NULL, expires INTEGER NOT NULL, wire BLOB NOT NULL,
    digest TEXT NOT NULL, visible INTEGER NOT NULL, summary TEXT NOT NULL,
    status TEXT NOT NULL, delivered_at INTEGER, error TEXT NOT NULL DEFAULT '',
    read INTEGER NOT NULL DEFAULT 0, starred INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0, trashed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS timeline ON messages(visible,created);
CREATE INDEX IF NOT EXISTS pending ON messages(status,expires,dest);
CREATE INDEX IF NOT EXISTS parents ON messages(parent,kind);
CREATE TABLE IF NOT EXISTS exchanged (
    peer TEXT NOT NULL, id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    seen INTEGER NOT NULL, PRIMARY KEY(peer,id)
);
CREATE INDEX IF NOT EXISTS by_message ON exchanged(id);
CREATE TABLE IF NOT EXISTS receipt_routes (
    id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, peer TEXT NOT NULL,
    PRIMARY KEY(id,peer)
);
CREATE TABLE IF NOT EXISTS bundle_tx (
    peer TEXT, id TEXT, ticket BLOB, digest BLOB, expires INTEGER, total INTEGER,
    progress INTEGER, offered INTEGER, PRIMARY KEY(peer,id)
);
CREATE TABLE IF NOT EXISTS bundle_rx (
    peer TEXT, id TEXT, ticket BLOB, digest BLOB, expires INTEGER, total INTEGER,
    progress INTEGER, proof BLOB, part BLOB, PRIMARY KEY(peer,ticket)
);
CREATE TABLE IF NOT EXISTS bundle_echo (
    peer TEXT, ticket BLOB, progress INTEGER, PRIMARY KEY(peer,ticket),
    FOREIGN KEY(peer,ticket) REFERENCES bundle_rx(peer,ticket) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS bundle_replay (
    peer TEXT, ticket BLOB, progress INTEGER, proof BLOB, PRIMARY KEY(peer,ticket),
    FOREIGN KEY(peer,ticket) REFERENCES bundle_rx(peer,ticket) ON DELETE CASCADE
);
CREATE VIEW IF NOT EXISTS bundle_feedback AS
    SELECT r.rowid AS seq,r.peer,r.id,r.ticket,r.digest,r.expires,r.total,
           COALESCE(p.progress,r.progress) AS progress,COALESCE(p.proof,r.proof) AS proof
    FROM bundle_rx r LEFT JOIN bundle_replay p ON p.peer=r.peer AND p.ticket=r.ticket;
CREATE INDEX IF NOT EXISTS bundle_tx_id ON bundle_tx(id);
CREATE INDEX IF NOT EXISTS bundle_rx_id ON bundle_rx(id);
CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, event TEXT NOT NULL, peer TEXT NOT NULL,
    id TEXT NOT NULL, detail TEXT NOT NULL
);
"""


def station_file(root: Path, call: str) -> Path:
    # A slash in a portable callsign must never become a directory separator.
    return Path(root) / (callsign(call).encode("ascii").hex() + ".sqlite3")


def stations(root: Path) -> list[str]:
    result = []
    for path in Path(root).glob("*.sqlite3"):
        try:
            call = callsign(bytes.fromhex(path.stem).decode("ascii"))
            if station_file(root, call) == path and path.is_file():
                result.append(call)
        except ValueError:
            continue
    return sorted(result)


def _text(value, limit: int, label: str) -> str:
    if not isinstance(value, str) or len(value) > limit or "\x00" in value:
        raise ValueError(f"Invalid {label} (max {limit} characters)")
    value.encode("utf-8")
    return value


def _files(raw) -> tuple[Attachment, ...]:
    if not isinstance(raw, list) or len(raw) > 4:
        raise ValueError("Attach up to four files")
    result = []
    total = 0
    for item in raw:
        if (not isinstance(item, dict) or set(item) != {"name", "data"}
                or not isinstance(item["data"], str) or len(item["data"]) > 1398104):
            raise ValueError("Expected a file name and base64 data")
        name = _text(item["name"], 120, "filename")
        if (not name.strip() or len(name.encode()) > 120 or name in (".", "..")
                or any(c in "/\\:" or not c.isprintable() for c in name)):
            raise ValueError("Choose a plain filename of at most 120 UTF-8 bytes")
        try:
            data = base64.b64decode(item["data"], validate=True)
        except ValueError as exc:
            raise ValueError("Invalid attachment data") from exc
        total += len(data)
        if total > 1048576:
            raise ValueError("Attachments exceed 1 MiB")
        result.append(Attachment(name, data))
    return tuple(result)


def _content(data: dict) -> tuple[Attachment, ...]:
    if (not isinstance(data, dict) or set(data) - _FIELDS
            or data.get("kind") not in ("mail", "post", "dm", "reaction")):
        raise ValueError("Invalid message fields or type")
    for key, n in (("subject", 180), ("body", 32768), ("to", 254), ("parent", 32), ("topic", 65)):
        text = _text(data.get(key, ""), n, key)
        if len(text.encode()) > n:
            raise ValueError(f"{key} exceeds {n} UTF-8 bytes")
    for key, lo, hi in (("priority", 0, 2), ("hop_limit", 0, 8), ("ttl_days", 1, 90)):
        if key in data and (type(data[key]) is not int or not lo <= data[key] <= hi):
            raise ValueError(f"Expected {key} from {lo} to {hi}")
    return _files(data.get("files", []))


def compose(sender: str, data: dict, *, now: int, ident: str | None = None) -> Envelope:
    files = _content(data)
    dest = callsign(data["to"]) if data.get("to") else ""
    if dest == sender:
        raise ValueError("Choose another station as the recipient")
    return Envelope(
        id=new_id() if ident is None else ident, kind=data["kind"], sender=sender, to=dest,
        created=now, expires=now + 86400 * data.get("ttl_days", 14),
        subject=data.get("subject", ""), body=data.get("body", ""), parent=data.get("parent", ""),
        topic=data.get("topic", ""), priority=data.get("priority", 1),
        hop_limit=data.get("hop_limit", 5), files=files,
    )


def _digest(e: Envelope) -> str:
    # A delivery checksum over immutable fields. Independent of relay path and
    # DEFLATE implementation. A callsign is an assertion, not a signature.
    fields = [e.id, e.kind, e.sender, e.to, e.created, e.expires, e.body, e.subject,
              e.topic, e.parent, e.priority, e.hop_limit, [[f.name, len(f.data)] for f in e.files]]
    h = hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode("ascii"))
    for file in e.files:
        h.update(file.data)
    return h.hexdigest()[:32]


def _wire_hash(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()[:16]


def _proof(ticket: bytes, prefix: bytes) -> bytes:
    return _wire_hash(ticket + prefix)


def _settle_partials(db, peer: str, ident: str, raw: bytes) -> None:
    # Complete the exact tickets satisfied by any transport. Preserve the
    # return proof, so even a late replay cannot reserve staging space again.
    rows = db.execute("""SELECT ticket,digest FROM bundle_rx
        WHERE id=? AND peer=? AND total=? AND progress<total""", (ident, peer, len(raw))).fetchall()
    if rows:
        digest = _wire_hash(raw)
        for row in rows:
            if row["digest"] == digest:
                db.execute("""UPDATE bundle_rx SET progress=total,proof=?,part=X''
                    WHERE peer=? AND ticket=?""", (_proof(row["ticket"], raw), peer, row["ticket"]))
    db.execute("DELETE FROM bundle_rx WHERE id=? AND progress<total", (ident,))


def _insert(db, e: Envelope, raw: bytes, *, visible: bool, status: str, read: bool,
            arrival: dict | None = None) -> None:
    summary = dict(body=e.body, subject=e.subject, hop_limit=e.hop_limit, hops=e.hops,
                   wire_bytes=len(raw), files=[dict(name=f.name, size=len(f.data)) for f in e.files])
    if arrival:
        summary["arrival"] = arrival
    db.execute("""INSERT INTO messages
        (id,kind,sender,dest,topic,parent,priority,created,expires,wire,digest,visible,summary,status,read)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (e.id, e.kind, e.sender, e.to, e.topic, e.parent, e.priority, e.created, e.expires, raw,
         _digest(e), visible, json.dumps(summary, ensure_ascii=False), status, read))


def _view(row) -> dict:
    return dict(json.loads(row["summary"]), id=row["id"], kind=row["kind"], sender=row["sender"],
                to=row["dest"], topic=row["topic"], parent=row["parent"], created=row["created"],
                expires=row["expires"], priority=row["priority"], status=row["status"],
                delivered_at=row["delivered_at"], error=row["error"], **{k: bool(row[k]) for k in _FLAGS})


def _event(db, now: int, event: str, peer="", ident="", detail="") -> None:
    db.execute("INSERT INTO events(ts,event,peer,id,detail) VALUES(?,?,?,?,?)",
               (now, event, peer, ident, detail[:240]))
    db.execute("DELETE FROM events WHERE seq <= last_insert_rowid()-500")


def _changed(db) -> None:
    db.execute("UPDATE station SET revision=revision+1")


def _requeue(db, ident: str) -> None:
    # An old file or IP-link ACK must not confirm a *new* attempt made via
    # a different relay. Invalidate outstanding tickets in this same commit.
    db.execute("DELETE FROM bundle_tx WHERE id=?", (ident,))
    db.execute("DELETE FROM exchanged WHERE id=?", (ident,))
    db.execute("UPDATE messages SET status='queued',error='' WHERE id=?", (ident,))


def _delete_draft(db, ident: str, version: int | None) -> None:
    if version is None:
        db.execute("DELETE FROM drafts WHERE id=?", (ident,))
    elif type(version) is not int or not db.execute(
            "DELETE FROM drafts WHERE id=? AND version=?", (ident, version)).rowcount:
        raise Conflict("Draft changed elsewhere. Reload the latest draft before continuing.")


class Store:
    """One database per station. Mutations commit atomically and advance a revision."""

    def __init__(self, path: Path | str, call: str, *, clock=time.time):
        self.call = callsign(call)
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.clock = clock
        db = self._open()
        try:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(_SCHEMA)
            with db:
                db.execute("INSERT OR IGNORE INTO station(singleton,callsign) VALUES(1,?)", (self.call,))
                if db.execute("SELECT callsign FROM station").fetchone()[0] != self.call:
                    raise ValueError("Database belongs to a different callsign")
                db.execute("INSERT OR IGNORE INTO topics VALUES('skywave/general','Local community',1)")
        finally:
            db.close()

    @classmethod
    def at(cls, root: Path, call: str, **kwargs):
        return cls(station_file(root, call), call, **kwargs)

    def _open(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    @contextmanager
    def transaction(self, *, write=True):
        db = self._open()
        try:
            with db:
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                yield db
        finally:
            db.close()

    def now(self):
        return int(self.clock())

    def unread(self) -> dict:
        """Header counters for an operator outside the mailbox. Never fetch message bodies."""
        with self.transaction(write=False) as db:
            counts = dict(db.execute("""SELECT kind,count(*) FROM messages
                WHERE visible AND NOT read AND NOT trashed AND NOT archived AND kind!='reaction'
                  AND (topic='' OR topic IN (SELECT topic FROM topics WHERE joined))
                GROUP BY kind""").fetchall())
        return {"mail": counts.get("mail", 0), "channels": counts.get("post", 0) + counts.get("dm", 0)}

    def snapshot(self, since: int | None = None) -> dict | None:
        now = self.now()
        with self.transaction() as db:
            count = db.execute("""UPDATE messages SET status='expired', error=''
                WHERE expires<=? AND status IN ('queued','forwarded','failed')""", (now,)).rowcount
            if count:
                _changed(db)
            info = db.execute("SELECT * FROM station").fetchone()
            if since == info["revision"]:
                return None
            messages = [_view(r) for r in db.execute("""SELECT id,kind,sender,dest,topic,parent,
                priority,created,expires,summary,status,delivered_at,error,read,starred,archived,trashed
                FROM messages WHERE visible=1 ORDER BY created,rowid""")]
            drafts = [dict(json.loads(r["data"]), id=r["id"], version=r["version"], updated=r["updated"])
                      for r in db.execute("SELECT * FROM drafts ORDER BY updated DESC,rowid DESC")]
            contacts = [{**dict(r), "saved": bool(r["saved"])} for r in db.execute(
                "SELECT * FROM contacts ORDER BY saved DESC,last_heard DESC,call")]
            topics = [{**dict(r), "joined": bool(r["joined"])} for r in db.execute(
                "SELECT * FROM topics ORDER BY topic")]
            routes = dict(db.execute("SELECT destination,via FROM routes ORDER BY destination").fetchall())
            events = [dict(r) for r in db.execute("SELECT * FROM events ORDER BY seq DESC LIMIT 50")]
            transit = db.execute("""SELECT count(*) FROM messages WHERE visible=0 AND kind!='receipt'
                AND status IN ('queued','failed')""").fetchone()[0]
            receipts = db.execute("""SELECT count(*) FROM messages WHERE kind='receipt'
                AND status IN ('queued','failed')""").fetchone()[0]
            return dict(callsign=self.call, revision=info["revision"], relay=bool(info["relay"]),
                        messages=messages, drafts=drafts, topics=topics, contacts=contacts,
                        routes=routes, events=events, transit=transit, receipts=receipts)

    def save_draft(self, ident: str, data: dict, version: int | None = None) -> dict:
        if not isinstance(ident, str) or not _DRAFT_ID.fullmatch(ident):
            raise ValueError("Invalid draft ID")
        _content(data)
        now = self.now()
        with self.transaction() as db:
            old = db.execute("SELECT version FROM drafts WHERE id=?", (ident,)).fetchone()
            current = old[0] if old else 0
            if version is not None and (type(version) is not int or version != current):
                raise Conflict("Draft changed elsewhere. Keep a copy of your text before reloading.")
            # A channel uses the same draft key after each send. Reusing v1
            # would let an old tab replace the next draft under that key.
            next_version = max(current, db.execute("SELECT revision FROM station").fetchone()[0]) + 1
            db.execute("INSERT OR REPLACE INTO drafts VALUES(?,?,?,?)",
                       (ident, json.dumps(data, ensure_ascii=False), now, next_version))
            _changed(db)
            return dict(data, id=ident, version=next_version, updated=now)

    def delete_draft(self, ident: str, version: int | None = None) -> None:
        with self.transaction() as db:
            _delete_draft(db, ident, version)
            _changed(db)

    def queue(self, data: dict, *, ident: str | None = None, draft_id: str | None = None,
              draft_version: int | None = None) -> dict:
        if (draft_id is not None and (not isinstance(draft_id, str) or not _DRAFT_ID.fullmatch(draft_id))
                or draft_version is not None and draft_id is None):
            raise ValueError("Invalid draft reference")
        now = self.now()
        with self.transaction() as db:
            old = db.execute("SELECT * FROM messages WHERE id=?", (ident,)).fetchone() if ident else None
            e = compose(self.call, data, now=old["created"] if old else now, ident=ident)
            raw = encode(e)
            if old:
                if old["visible"] and old["sender"] == self.call and old["digest"] == _digest(e):
                    return _view(old)
                raise Conflict("Message ID is already in use")
            if e.topic and not db.execute("SELECT 1 FROM topics WHERE topic=? AND joined", (e.topic,)).fetchone():
                raise ValueError("Join this channel before posting")
            if e.parent:
                parent = db.execute("SELECT * FROM messages WHERE id=? AND visible", (e.parent,)).fetchone()
                if not parent or parent["topic"] != e.topic or parent["kind"] == "reaction":
                    raise ValueError("Reply must refer to a message in this conversation")
                if not e.topic and {parent["sender"], parent["dest"]} != {self.call, e.to}:
                    raise ValueError("Reply is addressed to a different conversation")
                if e.kind != "reaction" and parent["kind"] != e.kind:
                    raise ValueError("Reply must use the same message type")
                if e.kind == "reaction":
                    for r in db.execute("SELECT * FROM messages WHERE parent=? AND sender=? AND kind='reaction'",
                                        (e.parent, self.call)):
                        if json.loads(r["summary"])["body"] == e.body:
                            return _view(r)
            if draft_id is not None:
                draft = db.execute("SELECT data FROM drafts WHERE id=?", (draft_id,)).fetchone()
                if draft and json.loads(draft[0])["kind"] != e.kind:
                    raise ValueError("Draft belongs to another message type")
                _delete_draft(db, draft_id, draft_version)
            _insert(db, e, raw, visible=True, status="published" if e.topic else "queued", read=True)
            if e.to:
                db.execute("INSERT OR IGNORE INTO contacts(call) VALUES(?)", (e.to,))
            _event(db, now, "Published" if e.topic else "Queued", e.to or e.topic, e.id)
            _changed(db)
            return _view(db.execute("SELECT * FROM messages WHERE id=?", (e.id,)).fetchone())

    def flag(self, ids: list[str], flags: dict) -> None:
        if (not isinstance(ids, list) or not 1 <= len(ids) <= 5000 or not all(isinstance(i, str) for i in ids)
                or not isinstance(flags, dict) or not flags or set(flags) - _FLAGS
                or not all(type(v) is bool for v in flags.values())):
            raise ValueError("Invalid message selection or flags")
        with self.transaction() as db:
            sets = ",".join(f"{k}=?" for k in flags)
            db.executemany(f"UPDATE messages SET {sets} WHERE id=? AND visible",
                           [(*flags.values(), ident) for ident in ids])
            _changed(db)

    def retry(self, ident: str) -> None:
        with self.transaction() as db:
            ok = db.execute("""SELECT 1 FROM messages
                WHERE id=? AND visible AND NOT trashed AND sender=? AND expires>?
                AND status IN ('forwarded','failed')""", (ident, self.call, self.now())).fetchone()
            if not ok:
                raise ValueError("Only pending forwarded or failed messages can be retried")
            _requeue(db, ident)
            _event(db, self.now(), "Requeued", ident=ident)
            _changed(db)

    def contact(self, call: str, name: str | None, note="") -> None:
        call = callsign(call)
        if call == self.call:
            raise ValueError("Choose another station")
        with self.transaction() as db:
            if name is None:
                db.execute("UPDATE contacts SET saved=0,name='',note='' WHERE call=?", (call,))
                db.execute("DELETE FROM contacts WHERE call=? AND last_heard IS NULL", (call,))
            else:
                db.execute("""INSERT INTO contacts(call,name,note,saved) VALUES(?,?,?,1)
                    ON CONFLICT(call) DO UPDATE SET name=excluded.name,note=excluded.note,saved=1""",
                    (call, _text(name, 80, "contact name").strip(), _text(note, 360, "note")))
            _changed(db)

    def topic(self, topic: str, *, join: bool, description: str | None = None) -> None:
        if type(join) is not bool:
            raise ValueError("Expected a subscription switch")
        if not isinstance(topic, str) or not _TOPIC.fullmatch(topic):
            raise ValueError("Use community/channel with 1–32 lowercase letters, digits, _ or - in each part")
        with self.transaction() as db:
            db.execute("""INSERT INTO topics VALUES(?,COALESCE(?,''),?) ON CONFLICT(topic)
                DO UPDATE SET joined=excluded.joined,description=COALESCE(?,description)""",
                (topic, description, join, _text(description, 180, "description") if description is not None else None))
            _changed(db)

    def configure(self, *, relay: bool | None = None, destination: str | None = None,
                  via: str | None = None) -> None:
        with self.transaction() as db:
            if relay is not None:
                if type(relay) is not bool:
                    raise ValueError("Expected a relay switch")
                db.execute("UPDATE station SET relay=?", (relay,))
            if destination is not None:
                dest = "*" if destination == "*" else callsign(destination)
                if dest == self.call:
                    raise ValueError("Cannot route to yourself")
                if via:
                    peer = callsign(via)
                    if peer in (self.call, dest):
                        raise ValueError("Use a distinct next hop")
                    db.execute("INSERT OR REPLACE INTO routes VALUES(?,?)", (dest, peer))
                else:
                    db.execute("DELETE FROM routes WHERE destination=?", (dest,))
            _changed(db)

    def attachment(self, ident: str, index: int) -> Attachment:
        with self.transaction(write=False) as db:
            row = db.execute("SELECT wire FROM messages WHERE visible AND id=?", (ident,)).fetchone()
        if not row or type(index) is not int or index < 0:
            raise ValueError("Attachment not found")
        try:
            return decode(row[0]).files[index]
        except IndexError as exc:
            raise ValueError("Attachment not found") from exc
