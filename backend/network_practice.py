"""Disposable Skywave Network stations and an optional loopback-only practice mailbox."""
from __future__ import annotations

import base64
from contextlib import contextmanager, ExitStack
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import ssl
import subprocess
from tempfile import TemporaryDirectory
from threading import Event, Thread
from typing import Iterator

from .vendor.fireball_network import exchange, server
from .vendor.fireball_network.store import Store


_TOPIC = "skywave/general"
_LOOPBACK = "127.0.0.1"
_HOSTNAME = "practice-hub.test"


@dataclass(frozen=True)
class Practice:
    root: Path
    config: Path | None

    @property
    def hub(self) -> bool:
        return self.config is not None


def _stations(root: Path) -> Store:
    first, second = (Store.at(root, name) for name in ("FIELD1", "FIELD2"))
    first.contact(second.call, "Field desk · Practice")
    second.contact(first.call, "Ridge team · Practice")
    second.queue(dict(kind="mail", to=first.call, subject="Practice · Ridge team check-in",
                      body="Practice exercise for FIELD1\n\n"
                           "The field desk is open. We heard your last test at 14:20 UTC. "
                           "Please send the queued check-in, then look for a delivery receipt.\n\n"
                           "FIELD2 · Field desk"))
    second.queue(dict(kind="post", topic=_TOPIC,
                      body="Practice · Welcome, @FIELD1! The field desk is listening in #general. "
                           "Post a short signal report here when you’re ready."))
    exchange.sync(second, first)
    first.queue(dict(kind="dm", to=second.call,
                     body="Practice · FIELD1 at the ridge. I copy FIELD2 clearly. Please confirm."))
    return first


def _openssl() -> str | None:
    native = Path("C:/Program Files/Git/mingw64/bin/openssl.exe")
    if os.name == "nt" and native.is_file():
        return str(native)
    return shutil.which("openssl")


def _credentials(folder: Path, executable: str) -> None:
    """Create a one-day issuer and two independent leaf keys just for this session."""
    conf = folder / "openssl.cnf"
    conf.write_text("[req]\ndistinguished_name=dn\n[dn]\n", encoding="ascii")
    env = {k: os.environ[k] for k in ("SystemRoot", "PATH") if k in os.environ}
    env.update(OPENSSL_CONF=str(conf), HOME=str(folder), RANDFILE=str(folder / ".rnd"),
               TMP=str(folder), TEMP=str(folder), TMPDIR=str(folder))

    def run(*args):
        subprocess.run([executable, *args], cwd=folder, env=env, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True,
                       timeout=5, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))

    def request(name, *args):
        run("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
            "-nodes", "-keyout", name + ".key", "-subj", "/CN=Practice-" + name, *args)

    request("issuer", "-x509", "-days", "1", "-out", "issuer.pem",
            "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign",
            "-addext", "subjectKeyIdentifier=hash")
    pins = {}
    for serial, (name, usage) in enumerate((("FIELD1", "clientAuth"), ("HUB", "serverAuth")), 2):
        request(name, "-out", name + ".csr")
        ext = folder / "leaf.cnf"
        ext.write_text(f"basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n"
                       f"extendedKeyUsage={usage}\nsubjectAltName=DNS:{_HOSTNAME}\n"
                       "authorityKeyIdentifier=keyid\nsubjectKeyIdentifier=hash\n", encoding="ascii")
        run("x509", "-req", "-in", name + ".csr", "-CA", "issuer.pem", "-CAkey", "issuer.key",
            "-set_serial", str(serial), "-days", "1", "-out", name + ".pem", "-extfile", ext.name)
        der = ssl.PEM_cert_to_DER_cert((folder / (name + ".pem")).read_text("ascii"))
        pins[name] = hashlib.sha256(der).hexdigest()
    for call, peer in (("FIELD1", "HUB"), ("HUB", "FIELD1")):
        # FIELD1 may also forward practice posts received from FIELD2.
        policy = dict(sha256=pins[peer], topics=[_TOPIC], trust_relay=call == "HUB")
        cfg = dict(ca="issuer.pem", cert=call + ".pem", key=call + ".key", peers={peer: policy})
        (folder / (call + ".json")).write_text(json.dumps(cfg), encoding="ascii")


def _seed_hub(hub: Store, first: Store) -> None:
    # Share the existing welcome post before adding the mailbox-only fixtures.
    exchange.sync(first, hub)
    observations = (b"Practice station,UTC,Signal report,Conditions\r\n"
                    b"FIELD2,14:20,57,Light wind\r\n"
                    b"FIELD1,14:25,59,Clear\r\n")
    hub.queue(dict(kind="mail", to=first.call, subject="Practice · Afternoon signal log",
                   body="Practice · HUB received two simulated reports. "
                        "Open the attached log to compare the field stations.",
                   files=[dict(name="practice-signal-log.csv", data=base64.b64encode(observations).decode())]))
    hub.queue(dict(kind="post", topic=_TOPIC,
                   body="Practice · HUB is online. Post a signal report and check the thread "
                        "after the next mailbox poll."))


def _answer_posts(hub: Store) -> None:
    # Ask only for IDs. The reply is fixed text, even when a post has a file.
    with hub.transaction(write=False) as db:
        ids = [row[0] for row in db.execute("""
            SELECT m.id FROM messages m WHERE m.kind='post' AND m.topic=? AND m.sender='FIELD1'
            AND NOT m.trashed AND m.expires>? AND NOT EXISTS (
                SELECT 1 FROM messages r WHERE r.parent=m.id AND r.sender='HUB' AND r.kind='post')
            ORDER BY m.rowid LIMIT 64""", (_TOPIC, hub.now()))]
    for ident in ids:
        hub.queue(dict(kind="post", topic=_TOPIC, parent=ident,
                       body="Practice · Copy, @FIELD1. HUB received your post."))


def _serve(listener: socket.socket, endpoint: server.Endpoint, stop: Event) -> None:
    while not stop.is_set():
        try:
            conn, _ = listener.accept()
        except TimeoutError:
            continue
        except OSError:
            return
        with conn:
            try:
                endpoint.respond(conn)
                _answer_posts(endpoint.store)
            except (OSError, ValueError, sqlite3.Error):
                # A disconnected or unauthenticated client cannot end the session.
                continue


@contextmanager
def _mailbox(folder: Path, first: Store, executable: str) -> Iterator[Path]:
    folder.mkdir(mode=0o700)
    _credentials(folder, executable)
    hub = Store.at(folder / "station", "HUB")
    endpoint = server.Endpoint(hub, folder / "HUB.json", server=True, timeout=3)
    server.Endpoint(first, folder / "FIELD1.json")  # Validate the client configuration offline.
    with socket.create_server((_LOOPBACK, 0), backlog=4) as listener:
        listener.settimeout(.2)
        target = dict(config="FIELD1.json", address=_LOOPBACK, hostname=_HOSTNAME,
                      port=listener.getsockname()[1], max_bytes=8192)
        config = folder / "mailboxes.json"
        config.write_text(json.dumps({"FIELD1": {"HUB": target}}), encoding="ascii")
        _seed_hub(hub, first)
        stop = Event()
        thread = Thread(target=_serve, args=(listener, endpoint, stop), name="practice-mailbox")
        thread.start()
        try:
            yield config
        finally:
            stop.set()
            thread.join()


@contextmanager
def practice() -> Iterator[Practice]:
    """Yield local fixture paths without changing the app's settings or process environment."""
    with TemporaryDirectory(prefix="skywave-practice-") as temp, ExitStack() as stack:
        base = Path(temp).resolve()
        root = base / "network"
        first = _stations(root)
        config = None
        executable = _openssl()
        if executable:
            try:
                config = stack.enter_context(_mailbox(base / "mailbox", first, executable))
            except (OSError, subprocess.SubprocessError, ValueError, NotImplementedError):
                # The two local profiles also work on hosts without usable TLS tooling.
                pass
        yield Practice(root=root, config=config)
