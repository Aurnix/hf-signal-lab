"""Read-only first-pass exchange planning. No modem or peer mailbox access."""

from __future__ import annotations

from itertools import islice

from . import airtime, batch as framing, exchange, wire
from .store import Store

_IQ_PACKET = 65536
_FRAGMENT = 19  # FF/1 and FQ/1 add the same header to each part of a split transfer.


def sync_options(mode: str = "local", *, snr_db: int = 20, turnaround_ms: int = 550,
                 batch: bool = True) -> dict:
    """Shared run limits. Pass to sync_batch if packet_bytes is present, else sync."""
    if type(batch) is not bool:
        raise ValueError("Expected a batch switch")
    if mode == "local":
        return dict(limit=100, byte_limit=8 * 1024 * 1024)
    if mode == "hf":
        airtime.estimate(1, snr_db=snr_db, turnaround_ms=turnaround_ms)
        maximum, packet = 32768, airtime.packet_budget(snr_db)
    elif mode == "wideband":
        if type(snr_db) is not int or snr_db not in (10, 20, 30):
            raise ValueError("Select +10, +20 or +30 dB for wideband")
        maximum, packet = 2 * 1024 * 1024, _IQ_PACKET
    else:
        raise ValueError("Unknown link")
    if batch:
        return dict(limit=32, byte_limit=maximum, packet_bytes=packet)
    return dict(limit=4, byte_limit=maximum)


def preview(a: Store, b: Store, *, mode: str = "local", snr_db: int = 20,
            turnaround_ms: int = 550, batch: bool = True) -> dict:
    """Summarize eligible A→B groups before the first refusal or budget boundary.

    Only B's subscriptions and relay switch are read. This does not predict
    concurrent changes, modem errors, or work in the reverse/receipt passes.
    HF estimates include link ACKs on the first attempt. A Network receipt
    already queued at A counts as an ordinary outgoing envelope.
    """
    options = sync_options(mode, snr_db=snr_db, turnaround_ms=turnaround_ms, batch=batch)
    if a.call == b.call:
        raise ValueError("Choose a different peer")
    limit, maximum = options["limit"], options["byte_limit"]
    grouped = "packet_bytes" in options
    hf = mode == "hf"
    packet = airtime.packet_budget(snr_db) if hf else _IQ_PACKET if mode == "wideband" else 0

    def estimate(size):
        return airtime.estimate(size, snr_db=snr_db, turnaround_ms=turnaround_ms)

    with b.transaction(write=False) as db:
        relay = bool(db.execute("SELECT relay FROM station").fetchone()[0])

    # One extra eligible offer detects continuation without scanning or
    # retaining the rest of the mailbox. Never request a mutating snapshot.
    source = exchange.offers(a, b.call, exchange.subscriptions(b), limit=limit + 1)
    pending = islice(source, limit)
    groups = framing._groups(pending, packet, maximum) if grouped else ([item] for item in pending)
    counts = dict.fromkeys(wire.KINDS, 0)
    topics = set()
    batches = chunks = wire_bytes = transport_bytes = transit = oversize = 0
    seconds = standalone = 0.0
    blocked = False
    more = True
    for items in groups:
        size = sum(len(item.raw) for item in items)
        if wire_bytes + size > maximum:
            # _groups emits the first budget-blocking envelope as a singleton.
            if size > maximum:
                oversize = size
            break
        onward = 0
        group_topics = set()
        for item in items:
            e = wire.decode(item.raw)
            if e.topic:
                group_topics.add(e.topic)
            elif e.to != b.call:
                onward += 1
        if onward and not relay:
            # Batch acceptance is atomic. Even direct siblings must wait.
            blocked = True
            break

        topics.update(group_topics)
        transit += onward
        wire_bytes += size
        batches += 1
        for item in items:
            counts[item.kind] += 1
        payload = len(framing._frame(tuple(item.raw for item in items))) if grouped else size
        parts = 0
        if hf:
            result = estimate(payload)
            parts = result["chunks"]
            seconds += result["seconds"]
            standalone += sum(estimate(len(item.raw))["seconds"] for item in items)
        elif packet:
            width = packet - _FRAGMENT
            parts = 1 if payload <= packet else (payload + width - 1) // width
        chunks += parts
        transport_bytes += payload + (parts * _FRAGMENT if parts > 1 else 0)
    else:
        more = next(source, None) is not None

    outgoing = sum(counts.values())
    return dict(mode=mode, batch=grouped, limit=limit, byte_limit=maximum, packet_bytes=packet,
                outgoing=outgoing, counts=counts, transit=transit, topics=sorted(topics),
                wire_bytes=wire_bytes, transport_bytes=transport_bytes, batches=batches, chunks=chunks,
                saved_bursts=outgoing - batches, seconds=seconds if hf else None,
                standalone_seconds=standalone if hf else None, saved_seconds=standalone - seconds if hf else None,
                mcs=estimate(1)["mcs"] if hf else None, more=more, oversize_bytes=oversize,
                relay_blocked=blocked)
