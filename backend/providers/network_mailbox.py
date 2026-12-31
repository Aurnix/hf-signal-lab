"""Reviewed mailbox access. Every call performs at most one explicit TLS exchange."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass, replace
import hashlib
import ipaddress
import json
import os
from pathlib import Path, PureWindowsPath
import re
import secrets
import sqlite3
import stat
from threading import Lock
from time import monotonic

from ..vendor.fireball_network import bundle, exchange, server, wire
from ..vendor.fireball_network.store import Conflict, Store


_CONFIG_ERROR = "Mailbox configuration unavailable. Ask the host operator to check the setup."
_STALE = "Mailbox review expired or changed. Review this poll again."
_POLL_ERROR = "Mailbox poll failed. Check the trusted node and station setup before reviewing again."
_TTL = 120
_LINK_TTL = 900
_LINK_STALE = "Live IP link stopped or changed. Review the mailbox before reconnecting."
_LINK_ERROR = "Live IP link stopped after a failed poll. Check the trusted node before reconnecting."
_OVERLAP = "A mailbox poll is already running. Review again when it finishes."
_review_lock = Lock()
_busy = Lock()
_FAILURES = (OSError, ValueError, TypeError, KeyError, OverflowError, RuntimeError, sqlite3.Error)


@dataclass(frozen=True)
class _Review:
    station: str
    path: Path
    peer: str
    revision: int
    fingerprint: tuple
    scope: bytes
    deadline: float
    expires: int


_reviews: dict[str, _Review] = {}
_links: dict[str, _Review] = {}
_polling: set[Path] = set()


def _file(path, *, parent=None, limit=128 * 1024):
    """Read only host-configured, bounded regular files. Exclude UNC/device paths."""
    if (not isinstance(path, str) or not path or len(path) > 4096
            or PureWindowsPath(path).drive.startswith("\\\\") or path.startswith("//")):
        raise ValueError()
    p = Path(path)
    if ".." in p.parts:
        raise ValueError()
    if not p.is_absolute():
        if parent is None or p.anchor:
            raise ValueError()
        p = parent / p
    p = Path(os.path.abspath(p))
    for entry in (*reversed(p.parents), p):
        st = entry.lstat()
        if stat.S_ISLNK(st.st_mode) or getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError()
    if not stat.S_ISREG(st.st_mode) or not 0 < st.st_size <= limit:
        raise ValueError()
    with p.open("rb") as f:
        raw = f.read(limit + 1)
    if len(raw) != st.st_size:
        raise ValueError()
    return p, raw, (p, st.st_dev, st.st_ino, st.st_mtime_ns, hashlib.sha256(raw).digest())


def _validate_target(cfg):
    if (not isinstance(cfg, dict) or set(cfg) != {"config", "address", "port", "hostname", "max_bytes"}
            or not isinstance(cfg["config"], str) or not cfg["config"]
            or not isinstance(cfg["address"], str) or "%" in cfg["address"]
            or type(cfg["port"]) is not int or not 1 <= cfg["port"] <= 65535
            or type(cfg["max_bytes"]) is not int
            or not bundle.MIN_BUNDLE <= cfg["max_bytes"] <= bundle.MAX_BUNDLE):
        raise ValueError()
    ip = ipaddress.ip_address(cfg["address"])
    ip = getattr(ip, "ipv4_mapped", None) or ip
    if ip.is_multicast or ip.is_unspecified or str(ip) == "255.255.255.255":
        raise ValueError()
    name = cfg["hostname"]
    if (not isinstance(name, str) or not 1 <= len(name) <= 253 or
            any(not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", label)
                for label in name.split("."))):
        raise ValueError()


def _directory(call):
    path = os.getenv("SKYWAVE_MAILBOX_CONFIG")
    if not path:
        return {}, None, None
    try:
        location, raw, stamp = _file(path)
        data = json.loads(raw, object_pairs_hook=server._unique)
        if not isinstance(data, dict) or len(data) > 256:
            raise ValueError()
        for station, peers in data.items():
            if wire.callsign(station) != station or not isinstance(peers, dict) or len(peers) > 256:
                raise ValueError()
            for name, cfg in peers.items():
                if wire.callsign(name) != name or name == station:
                    raise ValueError()
                _validate_target(cfg)
        return data.get(call, {}), location.parent, stamp
    except _FAILURES:
        raise RuntimeError(_CONFIG_ERROR) from None


def mailbox_peers(store: Store) -> dict:
    """Expose only this station's allowlisted callsigns. Never resolve hosts or probe a link."""
    peers, _, _ = _directory(store.call)
    return {"configured": bool(peers), "peers": sorted(peers)}


def _inputs(call, peer):
    peers, folder, stamp = _directory(call)
    if not isinstance(peer, str) or peer not in peers:
        raise ValueError("Choose a configured mailbox peer.")
    cfg = peers[peer]
    path, raw, policy = _file(cfg["config"], parent=folder)
    settings = json.loads(raw, object_pairs_hook=server._unique)
    credentials = tuple(_file(settings[k], parent=path.parent, limit=1024 * 1024)[2]
                        for k in ("cert", "key", "ca"))
    return cfg, path, (stamp, policy, *credentials)


def _revision(store):
    with store.transaction(write=False) as db:
        return db.execute("SELECT revision,relay FROM station").fetchone()


def _scope(db, path):
    """Fingerprint station identity and policy, independent of message progress."""
    st = path.stat()
    digest = hashlib.sha256()
    digest.update(f"{st.st_dev}:{st.st_ino}\n".encode("ascii"))
    for query in ("SELECT callsign,relay FROM station",
                  "SELECT destination,via FROM routes ORDER BY destination",
                  "SELECT topic FROM topics WHERE joined ORDER BY topic"):
        digest.update(query.encode("ascii"))
        for row in db.execute(query):
            digest.update(json.dumps(tuple(row), separators=(",", ":")).encode("ascii"))
    return digest.digest()


def mailbox_preview(store: Store, peer: str) -> dict:
    """Review the first 64 eligible envelopes without exporting or advancing any transfer."""
    if not isinstance(peer, str) or peer not in _directory(store.call)[0]:
        raise ValueError("Choose a configured mailbox peer.")
    try:
        cfg, path, fingerprint = _inputs(store.call, peer)
        endpoint = server.Endpoint(store, path, max_bytes=cfg["max_bytes"])
        policy = endpoint.peers[peer]
        with store.transaction(write=False) as db:
            revision, relay = db.execute("SELECT revision,relay FROM station").fetchone()
            scope = _scope(db, store.path)
        topics = policy.topics & exchange.subscriptions(store)
        messages = receipts = size = 0
        truncated = False
        expires = store.now() + _TTL
        for item in exchange.offers(store, peer, topics, limit=65):
            if messages + receipts == 64:
                truncated = True
                break
            envelope = wire.decode(item.raw)
            if envelope.to and envelope.to != peer and not policy.trust_relay:
                raise ValueError()
            expires = min(expires, envelope.expires)
            size += len(item.raw)
            if item.kind == "receipt":
                receipts += 1
            else:
                messages += 1
        ttl = min(_TTL, expires - store.now())
        if (ttl <= 0 or _revision(store)[0] != revision
                or _inputs(store.call, peer)[2] != fingerprint):
            raise Conflict(_STALE)
    except Conflict:
        raise
    except _FAILURES:
        raise RuntimeError(_CONFIG_ERROR) from None
    token = secrets.token_urlsafe(24)
    now = monotonic()
    with _review_lock:
        for key, prior in list(_reviews.items()):
            if prior.deadline <= now:
                del _reviews[key]
        if len(_reviews) >= 128:
            del _reviews[next(iter(_reviews))]
        _reviews[token] = _Review(store.call, store.path.absolute(), peer, revision,
                                  fingerprint, scope, now + ttl, expires)
    return dict(station=store.call, peer=peer, revision=revision, review=token, expires_in=ttl,
                confirmation=f"{store.call} -> {peer}", max_bytes=cfg["max_bytes"],
                topics=sorted(topics), trust_relay=policy.trust_relay,
                accept_relay=bool(relay and policy.accept_relay), messages=messages,
                receipts=receipts, wire_bytes=size, truncated=truncated)


class _ReviewedStation:
    """Recheck inside each mailbox transaction, including after the TLS handshake."""

    def __init__(self, store, review):
        self.store, self.review = store, review
        self.call, self.now = store.call, store.now

    @contextmanager
    def transaction(self, *, write=True):
        with self.store.transaction(write=write) as db:
            if (db.execute("SELECT revision FROM station").fetchone()[0] != self.review.revision
                    or self.now() >= self.review.expires or monotonic() >= self.review.deadline):
                raise Conflict(_STALE)
            yield db


def _consume(store, peer, review, revision, confirmation, *, live=False):
    expected = f"{store.call} -> {peer}"
    if live:
        expected = f"LINK {expected} 15 MIN"
    if (not isinstance(peer, str) or not isinstance(review, str) or len(review) != 32
            or type(revision) is not int or confirmation != expected):
        raise ValueError("Confirm the selected station and mailbox peer.")
    with _review_lock:
        approved = _reviews.pop(review, None)
    if (not approved or approved.station != store.call or approved.path != store.path.absolute()
            or approved.peer != peer or approved.revision != revision or approved.deadline <= monotonic()):
        raise Conflict(_STALE)
    return approved


@contextmanager
def _slot(path):
    """Serialize manual and live polls per station without blocking stop requests."""
    with _review_lock:
        if path in _polling:
            raise Conflict(_OVERLAP)
        _polling.add(path)
    try:
        yield
    finally:
        with _review_lock:
            _polling.discard(path)


class _LinkedStation:
    """Accept queue changes, but check the grant and policy at transaction boundaries."""

    def __init__(self, store, session, approved):
        self.store, self.session, self.approved = store, session, approved
        self.call, self.now = store.call, store.now

    def remaining(self):
        with _review_lock:
            if _links.get(self.session) is not self.approved:
                raise Conflict(_LINK_STALE)
        remaining = min(self.approved.deadline - monotonic(), self.approved.expires - self.now())
        if remaining <= 0:
            raise Conflict(_LINK_STALE)
        return remaining

    def _check(self, db):
        try:
            if (_scope(db, self.store.path) != self.approved.scope
                    or _inputs(self.call, self.approved.peer)[2] != self.approved.fingerprint):
                raise Conflict(_LINK_STALE)
        except _FAILURES:
            raise Conflict(_LINK_STALE) from None
        self.remaining()

    @contextmanager
    def transaction(self, *, write=True):
        with self.store.transaction(write=write) as db:
            self._check(db)
            yield db
            self._check(db)


def _exchange(guarded, approved):
    peer = approved.peer
    try:
        cfg, path, fingerprint = _inputs(guarded.call, peer)
        if approved.fingerprint != fingerprint:
            raise Conflict(_STALE)
        endpoint = server.Endpoint(guarded, path, max_bytes=cfg["max_bytes"])
        if _inputs(guarded.call, peer)[2] != fingerprint:
            raise Conflict(_STALE)
        _revision(guarded)
        if isinstance(guarded, _LinkedStation):
            endpoint.timeout = min(endpoint.timeout, guarded.remaining())
    except _FAILURES:
        raise Conflict(_STALE) from None
    try:
        result = endpoint.poll(peer, cfg["hostname"], address=cfg["address"], port=cfg["port"])
        if isinstance(guarded, _LinkedStation):
            _revision(guarded)
        keys = ("sent_bytes", "received_bytes", "received", "acked", "relayed", "receipts",
                "duplicates", "partial_files", "partial_bytes", "partial_total_bytes")
        if result["sender"] != peer or any(type(result[k]) is not int or result[k] < 0 for k in keys):
            raise ValueError()
        return dict(station=guarded.call, peer=peer, **{key: result[key] for key in keys})
    except Conflict:
        raise Conflict(_STALE) from None
    except _FAILURES:
        raise RuntimeError(_POLL_ERROR) from None


def mailbox_poll(store: Store, peer: str, *, review: str, revision: int, confirmation: str) -> dict:
    """Consume one local review and make exactly one mutually authenticated poll."""
    approved = _consume(store, peer, review, revision, confirmation)
    if not _busy.acquire(blocking=False):
        raise Conflict(_OVERLAP)
    try:
        with _slot(approved.path):
            return _exchange(_ReviewedStation(store, approved), approved)
    finally:
        _busy.release()


def mailbox_link_start(store: Store, peer: str, *, review: str, revision: int, confirmation: str) -> dict:
    """Consume a review for a fixed, process-local grant. No TLS connection or worker."""
    approved = _consume(store, peer, review, revision, confirmation, live=True)
    try:
        with store.transaction(write=False) as db:
            if (db.execute("SELECT revision FROM station").fetchone()[0] != approved.revision
                    or _scope(db, store.path) != approved.scope
                    or _inputs(store.call, peer)[2] != approved.fingerprint):
                raise Conflict(_STALE)
    except _FAILURES:
        raise Conflict(_STALE) from None
    with _review_lock:
        now, wall = monotonic(), store.now()
        if now >= approved.deadline or wall >= approved.expires:
            raise Conflict(_STALE)
        if approved.path in _polling:
            raise Conflict(_OVERLAP)
        for key, grant in list(_links.items()):
            if grant.deadline <= now or grant.path == approved.path:
                del _links[key]
        if len(_links) >= 128:
            raise Conflict("Too many active links. Stop another link before reviewing again.")
        session = secrets.token_urlsafe(24)
        _links[session] = replace(approved, deadline=now + _LINK_TTL, expires=wall + _LINK_TTL)
    return dict(station=store.call, peer=peer, session=session, expires_in=_LINK_TTL)


def _matching_link(station, path, peer, session):
    """Look up a grant while holding _review_lock."""
    if (not isinstance(peer, str) or not isinstance(session, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{32}", session)):
        raise ValueError("Expected a live mailbox link.")
    grant = _links.get(session)
    if (not grant or grant.station != station or grant.path != path.absolute()
            or grant.peer != peer):
        raise Conflict(_LINK_STALE)
    return grant


def mailbox_link_stop(station: str, path: Path, peer: str, *, session: str) -> dict:
    """Only the in-memory grant is needed, even while a poll holds a database lock."""
    with _review_lock:
        _matching_link(station, path, peer, session)
        del _links[session]
    return dict(station=station, peer=peer, stopped=True)


def mailbox_link_poll(store: Store, peer: str, *, session: str) -> dict:
    """Perform one exchange. Any failed exchange ends the grant without a retry."""
    with _review_lock:
        approved = _matching_link(store.call, store.path, peer, session)
        if approved.deadline <= monotonic() or approved.expires <= store.now():
            del _links[session]
            raise Conflict(_LINK_STALE)
    with _slot(approved.path):
        complete = False
        try:
            result = _exchange(_LinkedStation(store, session, approved), approved)
            complete = True
            return result
        except Conflict:
            raise Conflict(_LINK_STALE) from None
        except _FAILURES:
            raise RuntimeError(_LINK_ERROR) from None
        finally:
            if not complete:
                with _review_lock:
                    _links.pop(session, None)
