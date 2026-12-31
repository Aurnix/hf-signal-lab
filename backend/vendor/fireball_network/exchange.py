"""Durable store-and-forward with distinct link and end-to-end receipts.

All links deliver the same bytes to receive(). Never hold a SQLite transaction
across a modem call or a transaction on another station's database.
"""
from __future__ import annotations

from dataclasses import dataclass, replace
import json
from typing import Callable, Iterator

from .store import Conflict, Store, _changed, _digest, _event, _insert, _requeue, _settle_partials
from .wire import Envelope, callsign, decode, encode, new_id

Transport = Callable[[bytes, str, str], tuple[bytes, dict]]


@dataclass(frozen=True)
class Offer:
    id: str
    kind: str
    via: str
    raw: bytes


def _remember(db, now: int, peer: str, ident: str) -> None:
    db.execute("INSERT OR REPLACE INTO exchanged VALUES(?,?,?)", (peer, ident, now))


def _heard(db, now: int, peer: str) -> None:
    db.execute("""INSERT INTO contacts(call,last_heard) VALUES(?,?)
        ON CONFLICT(call) DO UPDATE SET last_heard=excluded.last_heard""", (peer, now))


def _previous(e: Envelope) -> str:
    return e.hops[-1] if e.hops else e.sender


def _remember_route(db, ident: str, peer: str) -> None:
    # A later courier delivery need not be the newest sending attempt.
    # Retain a bounded set of inbound neighbors for this exact parent.
    db.execute("INSERT OR REPLACE INTO receipt_routes VALUES(?,?)", (ident, peer))
    db.execute("""DELETE FROM receipt_routes WHERE rowid IN (
        SELECT rowid FROM receipt_routes WHERE id=? ORDER BY rowid DESC LIMIT -1 OFFSET 8)""",
               (ident,))


def _matches(row, e: Envelope) -> bool:
    return bool(row and row["kind"] != "receipt" and row["sender"] == e.to
                and row["dest"] == e.sender and row["digest"] == e.body)


def _receipt(db, call: str, now: int, e: Envelope) -> None:
    prior = db.execute("""SELECT id FROM messages WHERE kind='receipt' AND parent=?
                          AND sender=? AND expires>?""", (e.id, call, now)).fetchone()
    if prior:
        # Original retried after a lost receipt. Re-advertise the same receipt.
        _requeue(db, prior[0])
        return
    receipt = Envelope(new_id(), "receipt", call, e.sender, now, now + 14 * 86400,
                       parent=e.id, body=_digest(e), priority=2, hop_limit=e.hop_limit)
    _insert(db, receipt, encode(receipt), visible=False, status="queued", read=True)


def _accept(db, call: str, now: int, raw: bytes, e: Envelope, peer: str, *, link="transport") -> str:
    if _previous(e) != peer or call in (*e.hops, e.sender) or e.sender == e.to:
        raise ValueError("Wrong sending peer or routing loop")
    if e.expires <= now:
        raise ValueError("Envelope expired")
    if e.created > now + 300:
        raise ValueError("Envelope is from the future. Check station clocks")
    # Local evidence about the final hop only. Never forwarded or derived
    # from message content. A local profile can also issue a valid receipt.
    arrival = dict(peer=peer, link=link, at=now)
    transit = bool(e.to and e.to != call)
    if transit:
        if not db.execute("SELECT relay FROM station").fetchone()[0]:
            raise ValueError("This station is not accepting relay traffic")
        if len(e.hops) >= e.hop_limit:
            raise ValueError("No remaining relay hops")
    if e.topic and not db.execute("SELECT 1 FROM topics WHERE topic=? AND joined", (e.topic,)).fetchone():
        raise ValueError("Channel is not joined at this station")
    old = db.execute("SELECT digest,status,summary FROM messages WHERE id=?", (e.id,)).fetchone()
    if old and old["digest"] != _digest(e):
        raise Conflict("Conflicting message with the same ID")
    # Finish any partial transfer of this message, even if another link got
    # the full copy here first. Completed bundle ACK metadata stays available.
    _settle_partials(db, peer, e.id, raw)
    if old and e.to:
        summary = json.loads(old["summary"])
        if e.kind != "receipt" and not db.execute(
                "SELECT 1 FROM receipt_routes WHERE id=?", (e.id,)).fetchone():
            # Existing stations may predate the inbound-neighbor table.
            _remember_route(db, e.id, (summary["hops"] or [e.sender])[-1])
        # A transit copy needs the current path for loop and hop checks.
        # Preserve a destination's original wire and first arrival together.
        if transit and tuple(summary["hops"]) != e.hops:
            summary.update(hops=e.hops, wire_bytes=len(raw))
            db.execute("UPDATE messages SET wire=?,summary=? WHERE id=?",
                       (raw, json.dumps(summary, ensure_ascii=False), e.id))
            db.execute("DELETE FROM bundle_tx WHERE id=?", (e.id,))
    if e.kind == "receipt":
        original = db.execute("SELECT * FROM messages WHERE id=?", (e.parent,)).fetchone()
        if not _matches(original, e):
            raise ValueError("Receipt does not match the original sender, destination and content")
        db.execute("DELETE FROM bundle_tx WHERE id=?", (e.parent,))
        if not transit:
            if original["delivered_at"] is None:
                summary = json.loads(original["summary"])
                summary["arrival"] = arrival
                db.execute("""UPDATE messages SET status='delivered',delivered_at=?,summary=?,
                           error='' WHERE id=?""", (now, json.dumps(summary, ensure_ascii=False), e.parent))
                _event(db, now, "Delivered", e.sender, e.parent, f"Receipt via {peer} · {link}")
        else:
            # A returning destination receipt proves the next hop accepted the original.
            db.execute("UPDATE messages SET status='forwarded',error='' WHERE id=?", (e.parent,))
    elif e.to == call:
        _receipt(db, call, now, e)
    status = "relayed" if transit else "receipt" if e.kind == "receipt" else "received"
    if not old:
        _insert(db, e, raw, visible=not transit and e.kind != "receipt",
                status="queued" if transit else "received", read=transit or e.kind == "receipt",
                arrival=arrival if not transit and e.kind != "receipt" else None)
        if status != "receipt":
            _event(db, now, "Accepted for relay" if transit else "Received", peer, e.id, e.topic or e.kind)
    elif transit and old["status"] in ("forwarded", "failed"):
        # Make progress if a downstream relay or its return receipt was lost.
        _requeue(db, e.id)
    if e.to and e.kind != "receipt":
        _remember_route(db, e.id, peer)
    _remember(db, now, peer, e.id)
    _heard(db, now, peer)
    _changed(db)
    return "duplicate" if old else status


def receive(store: Store, raw: bytes, peer: str, *, link="transport") -> str:
    """Validate a complete envelope, persist it and any end receipt in one commit."""
    peer = callsign(peer)
    e = decode(raw)
    with store.transaction() as db:
        return _accept(db, store.call, store.now(), raw, e, peer, link=link)


def subscriptions(store: Store) -> set[str]:
    with store.transaction(write=False) as db:
        return {r[0] for r in db.execute("SELECT topic FROM topics WHERE joined")}


def _eligible(db, store, e, peer, relay, routes, remote_topics):
    if peer == e.sender or peer in e.hops:
        return False
    if e.sender != store.call and len(e.hops) >= e.hop_limit:
        return False
    if e.topic:
        return e.topic in remote_topics
    if not relay and e.sender != store.call:
        return False
    if peer == e.to:
        return True
    if len(e.hops) + int(e.sender != store.call) >= e.hop_limit:
        return False
    if e.kind == "receipt":
        if db.execute("SELECT 1 FROM receipt_routes WHERE id=? AND peer=?", (e.parent, peer)).fetchone():
            return True
        if db.execute("SELECT 1 FROM receipt_routes WHERE id=?", (e.parent,)).fetchone():
            return False
        # Pending receipts from an older station have one stored return path.
        row = db.execute("SELECT wire FROM messages WHERE id=?", (e.parent,)).fetchone()
        return bool(row and peer == _previous(decode(row[0])))
    return routes.get(e.to, routes.get("*")) == peer


def offers(store: Store, peer: str, remote_topics=(), *, limit=100, receipts_only=False,
           include_failed=True, skip_ids=()) -> Iterator[Offer]:
    """Missing items for one peer. Without an explicit subscription, send no posts."""
    peer = callsign(peer)
    if peer == store.call:
        raise ValueError("Choose a different peer")
    if type(limit) is not int or not 1 <= limit <= 5000:
        raise ValueError("Invalid exchange limit")
    topics = set(remote_topics)
    skipped = frozenset(skip_ids)
    cursor = None
    count = 0
    # Page by stable tuple. Close each read transaction before yielding to a link.
    while count < limit:
        with store.transaction(write=False) as db:
            relay = db.execute("SELECT relay FROM station").fetchone()[0]
            routes = dict(db.execute("SELECT * FROM routes").fetchall())
            params = [store.now(), peer, receipts_only, include_failed, peer]
            seek = ""
            if cursor:
                seek = " AND ((m.kind!='receipt'),-m.priority,m.created,m.rowid) > (?,?,?,?)"
                params.extend(cursor)
            rows = db.execute("""SELECT m.id,m.wire,m.kind,m.priority,m.created,m.rowid
                FROM messages m WHERE m.expires>? AND NOT m.trashed
                AND NOT EXISTS (SELECT 1 FROM exchanged x WHERE x.id=m.id AND x.peer=?)
                AND (NOT ? OR m.kind='receipt')
                AND ((m.topic='' AND (m.status='queued' OR (? AND m.status='failed')
                     OR (m.kind='receipt' AND m.status='forwarded' AND EXISTS (
                         SELECT 1 FROM receipt_routes rr WHERE rr.id=m.parent AND rr.peer=?))))
                     OR (m.topic!='' AND m.topic IN (SELECT topic FROM topics WHERE joined)))
                """ + seek + " ORDER BY m.kind!='receipt', -m.priority,m.created,m.rowid LIMIT 16",
                params).fetchall()
            outgoing = []
            for r in rows:
                cursor = (r["kind"] != "receipt", -r["priority"], r["created"], r["rowid"])
                if r["id"] in skipped:
                    continue
                e = decode(r["wire"])
                if not _eligible(db, store, e, peer, relay, routes, topics):
                    continue
                raw = r["wire"] if e.sender == store.call else encode(replace(e, hops=e.hops + (store.call,)))
                outgoing.append(Offer(e.id, e.kind, peer, raw))
                count += 1
                if count >= limit:
                    break
        yield from outgoing
        if len(rows) < 16:
            break


def _ack(db, now: int, peer: str, ident: str, detail: str = "", *, link="transport") -> None:
    _remember(db, now, peer, ident)
    # Local evidence of direct neighbor acknowledgments. Never put this in
    # the wire image or mistake it for a read or destination receipt.
    original = db.execute("""SELECT summary FROM messages WHERE id=? AND visible=1
                            AND sender=(SELECT callsign FROM station)""", (ident,)).fetchone()
    if original:
        count = db.execute("SELECT COUNT(*) FROM exchanged WHERE id=?", (ident,)).fetchone()[0]
        summary = json.loads(original["summary"])
        summary["handoff"] = dict(peer=peer, link=link, at=now, count=count)
        db.execute("UPDATE messages SET summary=? WHERE id=?",
                   (json.dumps(summary, ensure_ascii=False), ident))
    # Each subscription has its own channel progress. Directed traffic
    # needs only one successful next hop, regardless of transport.
    db.execute("""DELETE FROM bundle_tx WHERE id=? AND (peer=? OR EXISTS
        (SELECT 1 FROM messages WHERE id=? AND topic=''))""", (ident, peer, ident))
    db.execute("""UPDATE messages SET status='forwarded',error=''
        WHERE id=? AND topic='' AND status IN ('queued','failed')""", (ident,))
    _event(db, now, "Handed off", peer, ident, detail)
    _changed(db)


def handoff(store: Store, offer: Offer, *, detail: str = "", link="transport") -> None:
    """A positive link acknowledgment only. Never mark a message delivered here."""
    with store.transaction() as db:
        _ack(db, store.now(), offer.via, offer.id, detail, link=link)


def failed(store: Store, offer: Offer, error: str) -> None:
    with store.transaction() as db:
        db.execute("""UPDATE messages SET status='failed',error=?
            WHERE id=? AND topic='' AND status IN ('queued','failed')""", (error[:240], offer.id))
        _event(db, store.now(), "Link failed", offer.via, offer.id, error)
        _changed(db)


def sync(a: Store, b: Store, *, transport: Transport | None = None, limit: int = 100,
         byte_limit: int = 8 * 1024 * 1024, link: str = "transport") -> dict:
    """Two peers, with a final receipt pass. Each message commits independently.

    Supply a byte transport for a modem. Default is an in-process local link.
    Stop on link failure and allow the next sync to resume outstanding work.
    """
    if a.call == b.call or type(byte_limit) is not int or byte_limit < 1:
        raise ValueError("Expected two distinct stations and a positive byte limit")
    result = dict(peer=b.call, sent=0, received=0, receipts=0, duplicates=0, relayed=0,
                  wire_bytes=0, transport_bytes=0, seconds=0.0, attempts=0, chunks=0, errors=[], more=False)
    for source, target, only in ((a, b, False), (b, a, False), (a, b, True)):
        for item in offers(source, target.call, subscriptions(target), limit=limit, receipts_only=only):
            if result["wire_bytes"] + len(item.raw) > byte_limit:
                result["more"] = True
                if len(item.raw) > byte_limit:
                    result["errors"].append(f"{len(item.raw)} bytes exceeds link budget. Choose a larger link.")
                break
            try:
                raw, stats = transport(item.raw, source.call, target.call) if transport else (item.raw, {})
                if raw != item.raw:
                    raise ValueError("Transport did not recover the original bytes")
                state = receive(target, raw, source.call, link=link if transport else "local")
            except (ValueError, RuntimeError, OSError, TimeoutError) as exc:
                failed(source, item, str(exc))
                result["errors"].append(str(exc))
                result["more"] = True
                break
            handoff(source, item, detail=f"{len(raw)} B · {item.kind}", link=link if transport else "local")
            result["wire_bytes"] += len(raw)
            result["transport_bytes"] += stats.get("transport_bytes", len(raw))
            result["seconds"] += stats.get("seconds", 0.0)
            result["attempts"] += stats.get("attempts", 0)
            result["chunks"] += stats.get("chunks", 0)
            if "mcs" in stats:
                result["mcs"] = stats["mcs"]
            if state == "duplicate":
                result["duplicates"] += 1
            elif item.kind == "receipt":
                result["receipts"] += 1
            else:
                result["received" if source is b else "sent"] += 1
                result["relayed"] += int(state == "relayed")
        if not result["more"]:
            result["more"] = next(offers(source, target.call, subscriptions(target), limit=1,
                                         receipts_only=only), None) is not None
    for source, target in ((a, b), (b, a)):
        with source.transaction() as db:
            if not result["errors"] or result["wire_bytes"]:
                _heard(db, source.now(), target.call)
            _event(db, source.now(), "Exchange", target.call, detail=f"{result['wire_bytes']} B · "
                   f"{result['receipts']} receipts · {len(result['errors'])} errors")
            _changed(db)
    return result
