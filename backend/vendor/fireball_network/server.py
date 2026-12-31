"""One-round Fireball Network polls over mutually authenticated terrestrial TLS."""
from __future__ import annotations

import argparse
from contextlib import nullcontext
from dataclasses import dataclass
import hashlib
import ipaddress
import json
from pathlib import Path
import re
import socket
import sqlite3
import ssl
import struct
import sys
from time import monotonic
from types import SimpleNamespace

from . import bundle, exchange, wire
from .store import Store


_ALPN = "fireball-sync/1"
_READY = struct.Struct("!4s8s8sI")
_FRAME = struct.Struct("!4sII")
_PORT = 7943
_MAX_CONFIG = 128 * 1024


@dataclass(frozen=True)
class Peer:
    call: str
    sha256: str
    topics: frozenset[str]
    accept_relay: bool
    trust_relay: bool


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate configuration key")
        result[key] = value
    return result


def _peer(call, settings) -> Peer:
    if (wire.callsign(call) != call or not isinstance(settings, dict)
            or settings.keys() - {"sha256", "topics", "accept_relay", "trust_relay"}):
        raise ValueError("Invalid peer configuration")
    pin = settings.get("sha256")
    topics = settings.get("topics", [])
    accept, trust = settings.get("accept_relay", False), settings.get("trust_relay", False)
    if not isinstance(pin, str) or not re.fullmatch("[0-9a-fA-F]{64}", pin):
        raise ValueError("Expected a 64-digit hexadecimal leaf certificate SHA-256")
    if (not isinstance(topics, list) or len(topics) > 64
            or any(not isinstance(t, str) or not wire._TOPIC_NAME.fullmatch(t) for t in topics)
            or type(accept) is not bool or type(trust) is not bool):
        raise ValueError("Invalid peer channels or relay flags")
    return Peer(call, pin.lower(), frozenset(topics), accept, trust)


def _load(path: Path, station: str, server: bool):
    with path.open("rb") as f:
        raw = f.read(_MAX_CONFIG + 1)
    if len(raw) > _MAX_CONFIG:
        raise ValueError("Configuration exceeds 128 KiB")
    cfg = json.loads(raw, object_pairs_hook=_unique)
    if (not isinstance(cfg, dict) or cfg.keys() != {"ca", "cert", "key", "peers"}
            or not all(isinstance(cfg[k], str) and cfg[k] for k in ("ca", "cert", "key"))
            or not isinstance(cfg["peers"], dict) or not 1 <= len(cfg["peers"]) <= 256):
        raise ValueError("Configure ca, cert, key and 1..256 explicit peers")
    peers = {name: _peer(name, settings) for name, settings in cfg["peers"].items()}
    if station in peers or len({p.sha256 for p in peers.values()}) != len(peers):
        raise ValueError("Configure distinct certificates for other stations only")
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER if server else ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_3
    ctx.verify_mode = ssl.CERT_REQUIRED
    if server:
        ctx.num_tickets = 0
    else:
        ctx.check_hostname = True
        ctx.hostname_checks_common_name = False
    ctx.set_alpn_protocols([_ALPN])
    ctx.load_verify_locations(cafile=path.parent / cfg["ca"])
    # Never let a background service block waiting for an interactive password.
    ctx.load_cert_chain(path.parent / cfg["cert"], path.parent / cfg["key"], password=b"")
    return ctx, peers


def _address(address, port):
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("Choose port 1..65535")
    ip = ipaddress.ip_address(address)
    if getattr(ip, "scope_id", None):
        raise ValueError("Use an unscoped numeric IP address")
    return socket.AF_INET6 if ip.version == 6 else socket.AF_INET, (str(ip), port)


class _Stream:
    """One absolute socket deadline covers connect, handshake, request and response."""

    def __init__(self, sock, deadline):
        self.sock, self.deadline = sock, deadline

    def arm(self):
        remaining = self.deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError("Poll deadline exceeded")
        self.sock.settimeout(remaining)

    def handshake(self, peers):
        self.arm()
        self.sock.do_handshake()
        if self.sock.selected_alpn_protocol() != _ALPN:
            raise ValueError("Expected Fireball Sync protocol")
        pin = hashlib.sha256(self.sock.getpeercert(binary_form=True)).hexdigest()
        for peer in peers:
            if pin == peer.sha256:
                return peer
        raise ValueError("Peer certificate does not match the configured station")

    def send(self, raw):
        self.arm()
        self.sock.sendall(raw)

    def read(self, size):
        buf = bytearray()
        while len(buf) < size:
            self.arm()
            chunk = self.sock.recv(min(65536, size - len(buf)))
            if not chunk:
                raise ConnectionError("Incomplete poll")
            buf.extend(chunk)
        return bytes(buf)

    def frame(self, tag, limit):
        magic, agreed, size = _FRAME.unpack(self.read(_FRAME.size))
        if (magic != tag or not bundle.MIN_BUNDLE <= agreed <= limit
                or not 0 < size <= agreed or (tag == b"FBR\x01" and agreed != limit)):
            raise ValueError("Invalid poll frame or byte budget")
        return self.read(size), agreed


def _export(store, peer, size):
    topics = peer.topics & exchange.subscriptions(store)
    raw = bundle.export_bundle(store, peer.call, topics=topics, max_bytes=size)
    if not peer.trust_relay:
        # A local route must not accidentally disclose transit mail to an
        # ordinary leaf peer. Check even continuation fragments by message ID.
        with store.transaction(write=False) as db:
            for r in bundle._parse(raw)[2]:
                if r.kind == bundle._DATA:
                    row = db.execute("SELECT dest FROM messages WHERE id=?", (r.ident,)).fetchone()
                    if not row or row[0] not in ("", peer.call):
                        raise ValueError("Route requires a trusted relay")
    return raw


def _import(store, peer, raw):
    # Keep the bundle transaction open until we have also checked the author
    # of every completed record and every persisted initial prefix. This covers
    # transfers started under an older policy or through a different transport.
    with store.transaction() as db:
        view = SimpleNamespace(call=store.call, now=store.now, transaction=lambda: nullcontext(db))
        report = bundle.import_bundle(view, raw, peer=peer.call, allowed_topics=peer.topics,
                                      allow_relay=peer.accept_relay, link="ip")
        if report["errors"]:
            raise ValueError("Bundle contains a rejected record")
        if not peer.trust_relay:
            for r in bundle._parse(raw)[2]:
                if r.kind != bundle._DATA:
                    continue
                row = db.execute("""SELECT substr(part,?,6), progress, total FROM bundle_rx
                                    WHERE peer=? AND ticket=?""",
                                 (wire._HEADER.size + 1, peer.call, r.ticket)).fetchone()
                if not row or row[1] == row[2]:
                    author = db.execute("SELECT sender FROM messages WHERE id=?", (r.ident,)).fetchone()
                    if not author or author[0] != peer.call:
                        raise ValueError("Forwarded author requires a trusted relay")
                elif row[1] and wire._unpack_call(row[0]) != peer.call:
                    raise ValueError("Forwarded prefix requires a trusted relay")
    return report


class Endpoint:
    """A single station in either listening or polling mode. No implicit network I/O."""

    def __init__(self, store: Store, config: Path, *, server: bool = False,
                 max_bytes: int = 262144, timeout: int = 15):
        if type(max_bytes) is not int or not bundle.MIN_BUNDLE <= max_bytes <= bundle.MAX_BUNDLE:
            raise ValueError("Choose 1024..2097152 bytes per direction")
        if type(timeout) is not int or not 1 <= timeout <= 60:
            raise ValueError("Choose a deadline of 1..60 seconds")
        self.store, self.server = store, server
        self.max_bytes, self.timeout = max_bytes, timeout
        self.context, self.peers = _load(Path(config), store.call, server)

    def respond(self, conn: socket.socket) -> dict:
        """Handle one accepted connection. The caller owns the listening socket."""
        if not self.server:
            raise ValueError("Expected a listening endpoint")
        deadline = monotonic() + self.timeout
        with self.context.wrap_socket(conn, server_side=True, do_handshake_on_connect=False) as tls:
            stream = _Stream(tls, deadline)
            peer = stream.handshake(self.peers.values())
            stream.send(_READY.pack(b"FBH\x01", self.store.call.encode(), peer.call.encode(), self.max_bytes))
            incoming, size = stream.frame(b"FBQ\x01", self.max_bytes)
            stream.arm()
            report = _import(self.store, peer, incoming)
            outgoing = _export(self.store, peer, size)
            stream.send(_FRAME.pack(b"FBR\x01", size, len(outgoing)) + outgoing)
        return dict(report, sent_bytes=len(outgoing), received_bytes=len(incoming))

    def poll(self, peer: str, hostname: str, *, address: str = "127.0.0.1", port: int = _PORT) -> dict:
        """Contact only the operator-selected numeric address and verify its certificate SAN."""
        peer = wire.callsign(peer)
        if self.server or peer not in self.peers or not hostname or "\0" in hostname:
            raise ValueError("Choose a configured peer and server hostname")
        family, target = _address(address, port)
        deadline = monotonic() + self.timeout
        with socket.socket(family, socket.SOCK_STREAM) as conn:
            conn.settimeout(self.timeout)
            conn.connect(target)
            with self.context.wrap_socket(conn, server_hostname=hostname, do_handshake_on_connect=False) as tls:
                stream = _Stream(tls, deadline)
                policy = stream.handshake([self.peers[peer]])
                hello = stream.read(_READY.size)
                limit = _READY.unpack(hello)[3]
                if (not bundle.MIN_BUNDLE <= limit <= bundle.MAX_BUNDLE or
                        hello != _READY.pack(b"FBH\x01", peer.encode(), self.store.call.encode(), limit)):
                    raise ValueError("Unexpected station, client identity or byte limit")
                size = min(self.max_bytes, limit)
                outgoing = _export(self.store, policy, size)
                stream.send(_FRAME.pack(b"FBQ\x01", size, len(outgoing)) + outgoing)
                incoming, _ = stream.frame(b"FBR\x01", size)
                stream.arm()
                report = _import(self.store, policy, incoming)
        return dict(report, sent_bytes=len(outgoing), received_bytes=len(incoming))


def _serve(endpoint, bind, port):
    family, address = _address(bind, port)
    with socket.create_server(address, family=family, backlog=8) as listener:
        print(json.dumps(dict(listening=address, station=endpoint.store.call)), flush=True)
        while True:
            try:
                conn, _ = listener.accept()
            except ConnectionAbortedError:
                continue
            with conn:
                try:
                    print(json.dumps(endpoint.respond(conn)), flush=True)
                except (OSError, ValueError, sqlite3.Error) as exc:
                    print(json.dumps({"rejected": str(exc)[:240]}), file=sys.stderr, flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--station", type=wire.callsign, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--max-bytes", type=int, default=262144)
    parser.add_argument("--timeout", type=int, default=15, help="Socket deadline in seconds")
    commands = parser.add_subparsers(dest="mode", required=True)
    serve = commands.add_parser("serve", help="Listen until interrupted")
    serve.add_argument("--bind", default="127.0.0.1", help="Numeric local IP address")
    poll = commands.add_parser("poll", help="One authenticated exchange")
    poll.add_argument("--peer", type=wire.callsign, required=True)
    poll.add_argument("--hostname", required=True, help="Expected server certificate SAN")
    poll.add_argument("--address", default="127.0.0.1", help="Numeric server IP address")
    for sub in (serve, poll):
        sub.add_argument("--port", type=int, default=_PORT)
    args = parser.parse_args(argv)
    try:
        store = Store.at(args.root.expanduser(), args.station)
        endpoint = Endpoint(store, args.config.expanduser(), server=args.mode == "serve",
                            max_bytes=args.max_bytes, timeout=args.timeout)
        if args.mode == "serve":
            _serve(endpoint, args.bind, args.port)
        else:
            print(json.dumps(endpoint.poll(args.peer, args.hostname, address=args.address, port=args.port)))
    except KeyboardInterrupt:
        return 0
    except (OSError, ValueError, sqlite3.Error) as exc:
        parser.exit(2, f"{exc}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
