"""Fireball Sync v1. Carry bounded, resumable Network exchanges in ordinary files."""

from dataclasses import dataclass, replace
import os
import struct
import zlib

from . import exchange, wire
from .store import Store, _proof, _wire_hash as _hash

MIN_BUNDLE = 1024
MAX_BUNDLE = 2 * 1024 * 1024
_MAX_RECORDS = 64
_MAX_PARTIALS = 64
_MAX_RESERVED = 16 * 1024 * 1024
_MAX_TRACKED = 2048
_HEADER = struct.Struct("!4s8s8sH")
_ITEM = struct.Struct("!B16s8s16sIIII16s")
_CRC = struct.Struct("!I")
_MAGIC = b"FSB\x01"
_DATA, _ACK = 1, 2
_MIN_FIRST = 192  # Larger than the maximum v1 envelope routing header.


class _Restricted(ValueError):
    """An explicit per-link policy denies the entire file."""


def _policy(topic, dest, call, allowed_topics, allow_relay):
    if topic and allowed_topics is not None and topic not in allowed_topics:
        raise _Restricted("Topic is not permitted on this link")
    if dest and dest != call and not allow_relay:
        raise _Restricted("Relay traffic is not permitted on this link")


@dataclass(frozen=True)
class _Record:
    kind: int
    ident: str
    ticket: bytes
    digest: bytes
    expires: int
    total: int
    offset: int
    proof: bytes
    data: bytes = b""

    def pack(self):
        return _ITEM.pack(self.kind, bytes.fromhex(self.ident), self.ticket, self.digest,
                          self.expires, self.total, self.offset, len(self.data), self.proof) + self.data


def _address(raw: bytes) -> str:
    name = raw.rstrip(b"\0").decode("ascii")
    if wire.callsign(name) != name:
        raise ValueError("Noncanonical bundle address")
    return name


def _parse(raw: bytes):
    if not isinstance(raw, bytes) or not _HEADER.size + _CRC.size <= len(raw) <= MAX_BUNDLE:
        raise ValueError("Invalid bundle size")
    end = len(raw) - _CRC.size
    if zlib.crc32(raw[:end]) != _CRC.unpack_from(raw, end)[0]:
        raise ValueError("Bundle CRC mismatch")
    magic, src, dst, count = _HEADER.unpack_from(raw)
    sender, recipient = _address(src), _address(dst)
    if magic != _MAGIC or sender == recipient or count > _MAX_RECORDS:
        raise ValueError("Invalid bundle header")
    records = []
    seen = set()
    pos = _HEADER.size
    for _ in range(count):
        if pos + _ITEM.size > end:
            raise ValueError("Truncated bundle record")
        kind, ident, ticket, digest, expires, total, offset, size, proof = _ITEM.unpack_from(raw, pos)
        pos += _ITEM.size
        if (kind not in (_DATA, _ACK) or not 1 <= total <= wire.MAX_WIRE or offset + size > total
                or (kind == _DATA) != bool(size) or pos + size > end or not expires
                or (kind, ticket) in seen):
            raise ValueError("Invalid bundle record")
        seen.add((kind, ticket))
        records.append(_Record(kind, ident.hex(), ticket, digest, expires, total, offset, proof, raw[pos:pos+size]))
        pos += size
    if pos != end:
        raise ValueError("Trailing bytes in bundle")
    return sender, recipient, records


def inspect_bundle(raw: bytes) -> dict:
    """Structural preview only. Does not open a station or expose message bodies."""
    sender, recipient, records = _parse(raw)
    chunks = sum(r.kind == _DATA for r in records)
    return dict(sender=sender, recipient=recipient, records=len(records), chunks=chunks,
                acks=len(records) - chunks, payload_bytes=sum(len(r.data) for r in records),
                wire_bytes=len(raw))


def _prepare(db, now):
    db.execute("DELETE FROM bundle_rx WHERE expires<=?", (now,))
    db.execute("""DELETE FROM bundle_tx WHERE expires<=? OR EXISTS (
        SELECT 1 FROM exchanged x WHERE x.peer=bundle_tx.peer AND x.id=bundle_tx.id)""", (now,))


def _outgoing(db, peer, item, budget):
    raw = item.raw
    digest = _hash(raw)
    old = db.execute("SELECT * FROM bundle_tx WHERE peer=? AND id=?", (peer, item.id)).fetchone()
    if old and old["digest"] == digest:
        offset, ticket, high = old["progress"], old["ticket"], old["offered"]
    else:
        offset, ticket, high = 0, os.urandom(8), 0
    if not offset and budget < min(_MIN_FIRST, len(raw)):
        return None
    data = raw[offset:offset + budget]
    end = offset + len(data)
    expires = wire._HEADER.unpack_from(raw)[4]
    db.execute("INSERT OR REPLACE INTO bundle_tx VALUES(?,?,?,?,?,?,?,?)",
               (peer, item.id, ticket, digest, expires, len(raw), offset, max(high, end)))
    return _Record(_DATA, item.id, ticket, digest, expires, len(raw), offset,
                   _hash(raw[:end]), data)


def export_bundle(store: Store, peer: str, *, topics=(), max_bytes=256 * 1024,
                  skip_ids=(), receipts_only=False, publish=None) -> bytes:
    """Export missing prefixes without committing a handoff or assuming delivery.

    Couriers can exclude DATA already in their outbox. An optional synchronous
    publish(raw) hook runs before committing progress and acknowledgment state.
    It must be quick and must raise if it cannot publish.
    """
    peer = wire.callsign(peer)
    if peer == store.call:
        raise ValueError("Choose another station")
    if type(max_bytes) is not int or not MIN_BUNDLE <= max_bytes <= MAX_BUNDLE:
        raise ValueError("Choose a bundle size from 1 KiB to 2 MiB")
    if isinstance(topics, (str, bytes)):
        raise ValueError("Expected a collection of selected topics")
    remaining = max_bytes - _HEADER.size - _CRC.size
    records = []
    with store.transaction() as db:
        _prepare(db, store.now())
        # Emit each pending acknowledgment once. Repeated DATA restages its
        # proof in _put, so a lost return file costs one retry, not a replay
        # of the station's entire recent history on every idle poll.
        # Reserve at most half the initial space and record slots for feedback.
        pending = [_Record(_ACK, r["id"], r["ticket"], r["digest"], r["expires"], r["total"],
                           r["progress"], r["proof"]) for r in db.execute("""
            SELECT id,ticket,digest,expires,total,progress,proof FROM bundle_feedback r
            WHERE peer=? AND NOT EXISTS (SELECT 1 FROM bundle_echo e
                WHERE e.peer=r.peer AND e.ticket=r.ticket AND e.progress=r.progress)
            ORDER BY seq DESC LIMIT ?""", (peer, _MAX_RECORDS))]
        reserve = min(len(pending), remaining // (2 * _ITEM.size), _MAX_RECORDS // 2)
        records.extend(pending[:reserve])
        remaining -= reserve * _ITEM.size
        for offer in exchange.offers(store, peer, topics, limit=_MAX_RECORDS, skip_ids=skip_ids,
                                     receipts_only=receipts_only):
            if len(records) >= _MAX_RECORDS or remaining <= _ITEM.size:
                break
            record = _outgoing(db, peer, offer, remaining - _ITEM.size)
            if record is not None:
                records.append(record)
                remaining -= _ITEM.size + len(record.data)
        spare = min(_MAX_RECORDS - len(records), remaining // _ITEM.size)
        records.extend(pending[reserve:reserve + spare])
        db.executemany("INSERT OR REPLACE INTO bundle_echo VALUES(?,?,?)",
                       ((peer, r.ticket, r.offset) for r in records if r.kind == _ACK))
        db.execute("""DELETE FROM bundle_tx WHERE rowid IN (
            SELECT rowid FROM bundle_tx ORDER BY rowid DESC LIMIT -1 OFFSET ?)""", (_MAX_TRACKED,))
        body = _HEADER.pack(_MAGIC, store.call.encode(), peer.encode(), len(records))
        body += b"".join(r.pack() for r in records)
        data = body + _CRC.pack(zlib.crc32(body))
        if publish is not None:
            publish(data)
    return data


def _matches(row, r):
    return (row["id"] == r.ident and row["ticket"] == r.ticket and row["digest"] == r.digest
            and row["total"] == r.total and row["expires"] == r.expires)


def _feedback(db, store, now, peer, r, report, link):
    row = db.execute("SELECT * FROM bundle_tx WHERE peer=? AND ticket=?", (peer, r.ticket)).fetchone()
    if not row:
        return  # Old completed or superseded offer.
    if not _matches(row, r) or row["offered"] < r.offset < r.total:
        raise ValueError("Acknowledgment does not match the offered bytes")
    if r.offset and r.offset <= row["progress"]:
        return
    saved = db.execute("SELECT wire FROM messages WHERE id=?", (r.ident,)).fetchone()
    if not saved:
        raise ValueError("Missing original envelope")
    raw = saved[0]
    e = wire.decode(raw)
    if e.sender != store.call:
        raw = wire.encode(replace(e, hops=e.hops + (store.call,)))
    if _hash(raw) != r.digest or _proof(r.ticket, raw[:r.offset]) != r.proof:
        raise ValueError("Invalid prefix acknowledgment")
    if r.offset > row["offered"]:
        # Another link completed the same envelope, but crashed before its
        # local handoff. A valid full proof cannot advance this short offer.
        # Rotate its ticket so the next file exchange can finish normally.
        db.execute("DELETE FROM bundle_tx WHERE peer=? AND ticket=?", (peer, r.ticket))
        return
    if r.offset == r.total:
        exchange._ack(db, now, peer, r.ident, "Sync · " + link, link=link)
        report["acked"] += 1
    else:
        db.execute("UPDATE bundle_tx SET progress=? WHERE peer=? AND id=?", (r.offset, peer, r.ident))


def _check_route(db, store, now, peer, r, prefix, allowed_topics, allow_relay):
    """Reject undeliverable partials before reserving storage for a full file."""
    if len(prefix) < _MIN_FIRST:
        raise ValueError("Truncated initial fragment")
    reader = wire._Reader(prefix)
    magic, flags, ident, created, expires, path = wire._HEADER.unpack(reader.take(wire._HEADER.size))
    if (magic != wire._MAGIC or ident.hex() != r.ident or expires != r.expires
            or not 0 < expires - created <= wire.MAX_TTL or created > now + 300
            or not (path & 15) <= path >> 4 <= 8):
        raise ValueError("Invalid fragment routing metadata")
    origin = wire._unpack_call(reader.take(6))
    if flags & wire._TOPIC:
        topic = reader.take(reader.take(1)[0]).decode("ascii")
        _policy(topic, "", store.call, allowed_topics, allow_relay)
        if not db.execute("SELECT 1 FROM topics WHERE topic=? AND joined", (topic,)).fetchone():
            raise ValueError("Channel is not joined at this station")
    else:
        dest = wire._unpack_call(reader.take(6))
        _policy("", dest, store.call, allowed_topics, allow_relay)
        if dest != store.call and (not db.execute("SELECT relay FROM station").fetchone()[0]
                                   or (path & 15) >= path >> 4):
            raise ValueError("Fragment has no eligible relay")
    if flags & wire._PARENT:
        reader.take(16)
    hops = [wire._unpack_call(reader.take(6)) for _ in range(path & 15)]
    if (hops[-1] if hops else origin) != peer or store.call in [origin, *hops]:
        raise ValueError("Wrong sending peer or routing loop")


def _put(db, peer, r, offset, proof, part):
    # Replacing this row also deletes its bundle_echo entry via the foreign
    # key, even for a duplicate. Another export can then answer a lost ACK.
    db.execute("INSERT OR REPLACE INTO bundle_rx VALUES(?,?,?,?,?,?,?,?,?)",
               (peer, r.ident, r.ticket, r.digest, r.expires, r.total, offset, proof, part))


def _receive(db, store, now, peer, r, report, allowed_topics, allow_relay, link):
    prior = db.execute("SELECT * FROM bundle_rx WHERE peer=? AND ticket=?", (peer, r.ticket)).fetchone()
    if prior and not _matches(prior, r):
        raise ValueError("Conflicting transfer metadata")
    offset = prior["progress"] if prior else 0
    part = prior["part"] if prior else b""
    end = r.offset + len(r.data)
    replay = prior and db.execute("SELECT 1 FROM bundle_replay WHERE peer=? AND ticket=?",
                                  (peer, r.ticket)).fetchone()
    if replay or (not prior and (r.offset or end < r.total)):
        # The first courier fragment can arrive *after* another link committed
        # the complete envelope. Never allocate a second copy or reserve a
        # staging slot. Check the exact stored wire, including its route.
        saved = db.execute("SELECT wire FROM messages WHERE id=? AND expires=?",
                           (r.ident, r.expires)).fetchone()
        if saved and len(saved[0]) == r.total and _hash(saved[0]) == r.digest:
            raw = saved[0]
            if raw[r.offset:end] != r.data or _hash(raw[:end]) != r.proof:
                raise ValueError("Invalid duplicate fragment")
            if end < r.total:
                _check_route(db, store, now, peer, r, raw[:end], allowed_topics, allow_relay)
                _put(db, peer, r, r.total, _proof(r.ticket, raw), b"")
                # The local copy is complete. Acknowledge only bytes actually
                # offered under this ticket. The bounded completed-ticket
                # cache owns this metadata via ON DELETE CASCADE.
                db.execute("INSERT INTO bundle_replay VALUES(?,?,?,?)",
                           (peer, r.ticket, end, _proof(r.ticket, raw[:end])))
                report["duplicates"] += 1
                return
            # A complete retry still goes through normal acceptance, including
            # the original delivery receipt and any change of reverse route.
            offset, part = r.offset, raw[:r.offset]
        elif replay:
            # A newer relay path replaced the stored wire. Request its missing
            # prefix instead of using a proof for bytes no longer available.
            offset, part, prior = 0, b"", None
    if offset == r.total or r.offset > offset:
        # Lost local state or a gap requests the contiguous prefix again.
        _put(db, peer, r, offset, prior["proof"] if prior else _proof(r.ticket, b""), part)
        report["duplicates"] += int(offset == r.total)
        return
    candidate = part[:r.offset] + r.data
    if _hash(candidate) != r.proof:
        raise ValueError("Invalid cumulative fragment checksum")
    # If a prefix was damaged but its outer checksums were rewritten, its
    # acknowledgment will not verify at the sender. A retransmission from
    # the last verified offset must be able to repair the unconfirmed tail.
    combined = candidate
    if end <= offset and part[r.offset:end] == r.data:
        combined = part
        report["duplicates"] += 1
    if len(combined) == r.total:
        if _hash(combined) != r.digest:
            raise ValueError("Invalid whole transfer checksum")
        e = wire.decode(combined)
        _policy(e.topic, e.to, store.call, allowed_topics, allow_relay)
        if e.id != r.ident or e.expires != r.expires:
            raise ValueError("Mismatched envelope ID or expiry")
        state = exchange._accept(db, store.call, now, combined, e, peer, link=link)
        report[{"receipt": "receipts", "duplicate": "duplicates"}.get(state, state)] += 1
        _put(db, peer, r, r.total, _proof(r.ticket, combined), b"")
    else:
        _check_route(db, store, now, peer, r, combined, allowed_topics, allow_relay)
        _put(db, peer, r, len(combined), _proof(r.ticket, combined), combined)


def import_bundle(store: Store, raw: bytes, *, peer=None, allowed_topics=None, allow_relay=True,
                  link="file") -> dict:
    """Apply valid records. Explicit link restrictions reject the entire file."""
    if isinstance(allowed_topics, (str, bytes)) or type(allow_relay) is not bool:
        raise ValueError("Invalid link policy")
    if allowed_topics is not None:
        allowed_topics = set(allowed_topics)
    sender, recipient, records = _parse(raw)
    if recipient != store.call or (peer is not None and sender != wire.callsign(peer)):
        raise ValueError("Wrong sender or recipient for this bundle")
    report = dict(sender=sender, received=0, receipts=0, relayed=0, duplicates=0,
                  partial_bytes=0, acked=0, errors=[])
    now = store.now()
    with store.transaction() as db:
        _prepare(db, now)
        for r in records:
            db.execute("SAVEPOINT bundle_record")
            try:
                if not now < r.expires <= now + wire.MAX_TTL + 300:
                    raise ValueError("Expired or invalid transfer lifetime")
                if r.kind == _ACK:
                    _feedback(db, store, now, sender, r, report, link)
                else:
                    _receive(db, store, now, sender, r, report, allowed_topics, allow_relay, link)
                    count, reserved = db.execute("""SELECT COUNT(*),COALESCE(SUM(total),0)
                        FROM bundle_rx WHERE progress<total""").fetchone()
                    if count > _MAX_PARTIALS or reserved > _MAX_RESERVED:
                        raise ValueError("Incomplete transfer storage limit reached")
            except _Restricted:
                raise
            except ValueError as exc:
                db.execute("ROLLBACK TO bundle_record")
                report["errors"].append(f"{r.ident}: {exc}")
            finally:
                db.execute("RELEASE bundle_record")
        db.execute("""DELETE FROM bundle_rx WHERE rowid IN (
            SELECT rowid FROM bundle_rx WHERE progress=total ORDER BY rowid DESC LIMIT -1 OFFSET ?)""",
                   (_MAX_TRACKED,))
        count, size, total = db.execute("""SELECT COUNT(*),COALESCE(SUM(progress),0),COALESCE(SUM(total),0)
            FROM bundle_rx WHERE peer=? AND progress<total""", (sender,)).fetchone()
        report.update(partial_files=count, partial_bytes=size, partial_total_bytes=total)
    return report
