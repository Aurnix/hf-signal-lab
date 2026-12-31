"""Pack several next-hop Network envelopes into one bounded modem transfer."""
from __future__ import annotations

from collections.abc import Iterable, Iterator
from itertools import islice
import struct
import zlib

from . import exchange, wire
from .airtime import estimate
from .store import Store, _changed, _event


MAX_ITEMS = 64
MAX_BATCH_BYTES = 65536
_MAGIC = b"FBX\x01"
_HEADER = struct.Struct("!4sBB")  # version, compression flag, count
_SIZE = struct.Struct("!H")
_CRC = struct.Struct("!I")
_OVERHEAD = _HEADER.size + _CRC.size


def _check(items: tuple[bytes, ...], sender: str | None) -> None:
    previous = wire.callsign(sender) if sender is not None else None
    seen = set()
    for raw in items:
        envelope = wire.decode(raw)
        hop = exchange._previous(envelope)
        if previous is not None and previous != hop:
            raise ValueError("Sender does not match wire header")
        if envelope.id in seen:
            raise ValueError("Duplicate envelope ID within batch")
        previous = hop
        seen.add(envelope.id)


def _frame(items: tuple[bytes, ...]) -> bytes:
    if len(items) == 1:
        return items[0]
    body = b"".join(_SIZE.pack(len(raw)) + raw for raw in items)
    compressed = zlib.compress(body)
    flag = int(len(compressed) < len(body))
    payload = _HEADER.pack(_MAGIC, flag, len(items)) + (compressed if flag else body)
    return payload + _CRC.pack(zlib.crc32(payload))


def encode_batch(items: Iterable[bytes]) -> bytes:
    """Validate complete envelopes from one next hop. Singletons keep their wire format."""
    parts = tuple(islice(items, MAX_ITEMS + 1))
    if not 1 <= len(parts) <= MAX_ITEMS or any(not isinstance(raw, bytes) for raw in parts):
        raise ValueError("Expected 1..64 binary envelopes")
    if len(parts) > 1 and _OVERHEAD + sum(_SIZE.size + len(r) for r in parts) > MAX_BATCH_BYTES:
        raise ValueError("Batch exceeds size limit")
    _check(parts, None)
    return _frame(parts)


def _unpack(raw: bytes) -> tuple[bytes, ...]:
    if not isinstance(raw, bytes):
        raise ValueError("Expected binary data")
    if not raw.startswith(_MAGIC):
        return (raw,)
    if not _OVERHEAD <= len(raw) <= MAX_BATCH_BYTES:
        raise ValueError("Invalid batch size")
    end = len(raw) - _CRC.size
    if zlib.crc32(raw[:end]) != _CRC.unpack_from(raw, end)[0]:
        raise ValueError("Batch CRC mismatch")
    _, flag, count = _HEADER.unpack_from(raw)
    if flag not in (0, 1) or not 2 <= count <= MAX_ITEMS:
        raise ValueError("Invalid batch header")
    body = raw[_HEADER.size:end]
    if flag:
        z = zlib.decompressobj()
        try:
            body = z.decompress(body, MAX_BATCH_BYTES - _OVERHEAD + 1)
        except zlib.error as exc:
            raise ValueError("Invalid compressed batch") from exc
        if (len(body) > MAX_BATCH_BYTES - _OVERHEAD or not z.eof
                or z.unused_data or z.unconsumed_tail):
            raise ValueError("Oversized, incomplete or trailing compressed batch")
    parts = []
    pos = 0
    for _ in range(count):
        if pos + _SIZE.size > len(body):
            raise ValueError("Truncated batch length")
        size, = _SIZE.unpack_from(body, pos)
        pos += _SIZE.size
        if not size or pos + size > len(body):
            raise ValueError("Invalid envelope length")
        parts.append(body[pos:pos + size])
        pos += size
    if pos != len(body):
        raise ValueError("Trailing bytes in batch")
    return tuple(parts)


def decode_batch(raw: bytes, *, sender: str | None = None) -> tuple[bytes, ...]:
    """Return the original envelope bytes only after checking all CRCs and previous hops."""
    items = _unpack(raw)
    _check(items, sender)
    return items


def _groups(offers: Iterable[exchange.Offer], packet_bytes: int, remaining: int
            ) -> Iterator[list[exchange.Offer]]:
    """Greedy in offer order. Stop before the first envelope outside the sync budget."""
    pending = []
    size = _OVERHEAD
    for item in offers:
        n = len(item.raw)
        if n > remaining:
            if pending:
                yield pending
            yield [item]  # caller records the budget error or continuation
            return
        remaining -= n
        total = size + _SIZE.size + n
        if pending and (
            len(pending) == MAX_ITEMS or total > MAX_BATCH_BYTES or n > packet_bytes
            or (total > packet_bytes and len(_frame(tuple(i.raw for i in [*pending, item]))) > packet_bytes)
        ):
            yield pending
            pending = []
            size = _OVERHEAD
        if n > packet_bytes:
            yield [item]
        else:
            pending.append(item)
            size += _SIZE.size + n
    if pending:
        yield pending


def _exchange(source, target, items, transport, link):
    parts = tuple(o.raw for o in items)
    sent = _frame(parts)
    raw, stats = transport(sent, source.call, target.call) if transport else (sent, {})
    if not isinstance(raw, bytes) or raw != sent or stats.get("verified", True) is not True:
        raise ValueError("Transport did not recover the original bytes")
    recovered = _unpack(raw)
    if recovered != parts:
        raise ValueError("Batch did not recover the original envelopes")
    # Use the ordinary receive and handoff operations, with one transaction per
    # side. If any envelope is rejected, roll back all messages and receipts.
    with target.transaction() as db:
        now = target.now()
        states = [exchange._accept(db, target.call, now, r, wire.decode(r), source.call,
                                   link=link if transport else "local")
                  for r in recovered]
    with source.transaction() as db:
        now = source.now()
        for item in items:
            exchange._ack(db, now, item.via, item.id, f"{len(item.raw)} B · {item.kind}",
                          link=link if transport else "local")
    return states, len(raw), stats


def _record(result, items, states, size, stats, direction):
    result["batches"] += 1
    result["saved_bursts"] += len(items) - 1
    result["transport_bytes"] += stats.get("transport_bytes", size)
    for key in ("seconds", "attempts", "chunks"):
        result[key] += stats.get(key, 0)
    if "mcs" in stats:
        result["mcs"] = stats["mcs"]
    for item, state in zip(items, states):
        result["wire_bytes"] += len(item.raw)
        if state == "duplicate":
            result["duplicates"] += 1
        elif item.kind == "receipt":
            result["receipts"] += 1
        else:
            result[direction] += 1
            result["relayed"] += int(state == "relayed")
    # Compare against first-attempt HF airtime only when the adapter supplies
    # the required settings. Other links have different overhead models.
    if result["standalone_seconds"] is not None:
        try:
            for item in items:
                baseline = estimate(len(item.raw), snr_db=stats["snr_db"],
                                    turnaround_ms=stats["turnaround_ms"])
                if baseline["mcs"] != stats.get("mcs"):
                    raise ValueError("Different HF mode")
                result["standalone_seconds"] += baseline["seconds"]
        except (KeyError, ValueError):
            result["standalone_seconds"] = None


def sync_batch(a: Store, b: Store, *, transport: exchange.Transport | None = None,
               limit: int = 100, byte_limit: int = 8 * 1024 * 1024, packet_bytes: int = 4096,
               link: str = "transport") -> dict:
    """Run the same three passes as exchange.sync, accepting each batch atomically.

    byte_limit counts unbatched envelope bytes across all passes. packet_bytes
    bounds multi-envelope transfers. A larger single envelope uses the normal
    byte transport, which may fragment it or reject it according to link limits.
    """
    if a.call == b.call or type(byte_limit) is not int or byte_limit < 1:
        raise ValueError("Expected two distinct stations and a positive byte limit")
    if type(packet_bytes) is not int or not 1 <= packet_bytes <= MAX_BATCH_BYTES:
        raise ValueError("Expected a packet budget of 1..65536 bytes")
    result = dict(peer=b.call, sent=0, received=0, receipts=0, duplicates=0, relayed=0,
                  wire_bytes=0, seconds=0.0, attempts=0, chunks=0, errors=[], more=False,
                  batches=0, saved_bursts=0, transport_bytes=0, standalone_seconds=0.0)
    for source, target, only in ((a, b, False), (b, a, False), (a, b, True)):
        offers = exchange.offers(source, target.call, exchange.subscriptions(target),
                                 limit=limit, receipts_only=only)
        for items in _groups(offers, packet_bytes, byte_limit - result["wire_bytes"]):
            n = len(items[0].raw)
            if result["wire_bytes"] + n > byte_limit:
                result["more"] = True
                if n > byte_limit:
                    result["errors"].append(f"{n} bytes exceeds link budget. Choose a larger link.")
                break
            try:
                states, size, stats = _exchange(source, target, items, transport, link)
            except (ValueError, RuntimeError, OSError) as exc:
                for item in items:
                    exchange.failed(source, item, str(exc))
                result["errors"].append(str(exc))
                result["more"] = True
                break
            _record(result, items, states, size, stats, "received" if source is b else "sent")
        if not result["more"]:
            more = exchange.offers(source, target.call, exchange.subscriptions(target),
                                   limit=1, receipts_only=only)
            result["more"] = next(more, None) is not None
    for source, target in ((a, b), (b, a)):
        with source.transaction() as db:
            if not result["errors"] or result["wire_bytes"]:
                exchange._heard(db, source.now(), target.call)
            _event(db, source.now(), "Exchange", target.call, detail=f"{result['wire_bytes']} B · "
                   f"{result['receipts']} receipts · {len(result['errors'])} errors")
            _changed(db)
    baseline = result["standalone_seconds"]
    result["saved_seconds"] = None if baseline is None else baseline - result["seconds"]
    return result
