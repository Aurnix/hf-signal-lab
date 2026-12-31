"""Resumable software HF turns. Each nonempty Sync bundle fits one Direct packet."""
from __future__ import annotations

from math import isfinite

from . import bundle, exchange
from .airtime import estimate, packet_budget
from .store import Store, _changed, _event
from .wire import callsign


def progress(store: Store, peer: str) -> dict:
    """Read unexpired, incomplete byte prefixes for this peer without advancing them."""
    peer = callsign(peer)
    if peer == store.call:
        raise ValueError("Choose another station")
    result = {}
    with store.transaction(write=False) as db:
        now = store.now()
        for name, table in (("incoming", "bundle_rx"), ("outgoing", "bundle_tx")):
            count, size, total = db.execute(f"""
                SELECT COUNT(*),COALESCE(SUM(progress),0),COALESCE(SUM(total),0)
                FROM {table} WHERE peer=? AND expires>? AND progress>0 AND progress<total
            """, (peer, now)).fetchone()
            result[name] = dict(files=count, bytes=size, total=total)
    return result


def _pending(source, target):
    with source.transaction(write=False) as db:
        if db.execute("""SELECT 1 FROM bundle_feedback r WHERE peer=? AND expires>?
                       AND NOT EXISTS (SELECT 1 FROM bundle_echo e WHERE e.peer=r.peer
                       AND e.ticket=r.ticket AND e.progress=r.progress) LIMIT 1""",
                      (target.call, source.now())).fetchone():
            return True
    return next(exchange.offers(source, target.call, exchange.subscriptions(target), limit=1), None) is not None


def _restore_acks(store, peer, records):
    # Export suppresses repeated ACKs. If this turn failed, allow the exact
    # proofs in the failed packet to ride on the next turn without a new offer.
    acks = [(peer, r.ticket, r.offset) for r in records if r.kind == bundle._ACK]
    if acks:
        with store.transaction() as db:
            db.executemany("DELETE FROM bundle_echo WHERE peer=? AND ticket=? AND progress=?", acks)


def _transmit(transport, raw, source, target, plan, result):
    transfer = transport(raw, source, target)
    if not isinstance(transfer, tuple) or len(transfer) != 2:
        raise ValueError("Expected a recovered bundle and link statistics")
    recovered, stats = transfer
    if (not isinstance(recovered, bytes) or recovered != raw or not isinstance(stats, dict)
            or stats.get("verified", True) is not True):
        raise ValueError("Transport did not recover the original bundle")
    attempts = stats.get("attempts", 1)
    seconds = stats.get("seconds", 0.0)
    if (type(attempts) is not int or attempts < 1 or type(seconds) not in (int, float)
            or not 0 <= seconds <= 1e6 or not isfinite(seconds)
            or any(type(stats[k]) is not int for k in ("chunks", "wire_bytes", "transport_bytes", "mcs")
                   if k in stats)
            or any(stats[k] != plan[k] for k in ("chunks", "wire_bytes", "snr_db", "mcs", "turnaround_ms")
                   if k in stats)
            or stats.get("transport_bytes", len(raw)) != len(raw)):
        raise ValueError("Expected one Direct packet with the selected link settings")
    result["seconds"] += seconds
    result["attempts"] += attempts
    result["chunks"] += 1
    result["transport_bytes"] += len(raw)
    if "mcs" in stats:
        result["mcs"] = stats["mcs"]
    return recovered


def _transit_receipts(store, records):
    # import_bundle counts a forwarded receipt as a relay. exchange.sync
    # instead reports all new receipt envelopes in the receipts counter.
    ids = [r.ident for r in records if r.kind == bundle._DATA and r.offset + len(r.data) == r.total]
    if not ids:
        return set()
    with store.transaction(write=False) as db:
        params = ",".join("?" for _ in ids)
        return {row[0] for row in db.execute(f"""SELECT id FROM messages
                WHERE kind='receipt' AND dest!=? AND id IN ({params})""", (store.call, *ids))}


def _turn(source, target, direction, transport, result):
    topics = exchange.subscriptions(target)
    raw = bundle.export_bundle(source, target.call, topics=topics, max_bytes=result["packet_bytes"])
    records = bundle._parse(raw)[2]
    if not records:
        return
    plan = estimate(len(raw), snr_db=result["snr_db"], turnaround_ms=result["turnaround_ms"])
    try:
        recovered = _transmit(transport, raw, source.call, target.call, plan, result)
        result["wire_bytes"] += sum(len(r.data) for r in records)
        prior = _transit_receipts(target, records)
        received = bundle.import_bundle(target, recovered, peer=source.call, allowed_topics=topics, link="resume")
    except (RuntimeError, ValueError, OSError) as exc:
        _restore_acks(source, target.call, records)
        result["errors"].append(str(exc))
        return
    forwarded = 0
    if received["relayed"]:
        forwarded = min(received["relayed"], len(_transit_receipts(target, records) - prior))
    result[direction] += received["received"] + received["relayed"] - forwarded
    result["relayed"] += received["relayed"] - forwarded
    result["receipts"] += received["receipts"] + forwarded
    result["duplicates"] += received["duplicates"]
    result["acked"] += received["acked"]
    result["errors"].extend(received["errors"])


def resume(a: Store, b: Store, *, transport: exchange.Transport, snr_db: int = 20,
           turnaround_ms: int = 550, rounds: int = 2) -> dict:
    """Run up to four alternating turns in each direction over an explicit byte transport.

    Configure the supplied transport for the same SNR and turnaround. No local
    data copy or modem selection is implicit. All database transactions close
    before calling the modem, including transactions used to record the offer.
    """
    if a.call == b.call or not callable(transport):
        raise ValueError("Choose distinct stations and supply a byte transport")
    if type(rounds) is not int or not 1 <= rounds <= 4:
        raise ValueError("Choose 1..4 rounds")
    budget = packet_budget(snr_db)
    estimate(budget, snr_db=snr_db, turnaround_ms=turnaround_ms)
    result = dict(peer=b.call, sent=0, received=0, receipts=0, duplicates=0, relayed=0, acked=0,
                  wire_bytes=0, transport_bytes=0, seconds=0.0, attempts=0, chunks=0, errors=[],
                  snr_db=snr_db, turnaround_ms=turnaround_ms, packet_bytes=budget, rounds=0)
    for _ in range(rounds):
        start = result["chunks"]
        for source, target, direction in ((a, b, "sent"), (b, a, "received")):
            _turn(source, target, direction, transport, result)
            if result["errors"]:
                break
        if result["chunks"] == start:
            break
        result["rounds"] += 1
        if result["errors"]:
            break
    result.update(progress(a, b.call))
    result["more"] = bool(result["errors"]) or _pending(a, b) or _pending(b, a)
    if result["chunks"] or result["errors"]:
        for source, target in ((a, b), (b, a)):
            with source.transaction() as db:
                if result["chunks"]:
                    exchange._heard(db, source.now(), target.call)
                _event(db, source.now(), "HF exchange", target.call,
                       detail=f"{result['chunks']} packets · {result['transport_bytes']} B · "
                              f"{result['receipts']} receipts · {len(result['errors'])} errors")
                _changed(db)
    return result
