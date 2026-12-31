"""Skywave mailbox polling over isolated TLS and ephemeral loopback sockets."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
from threading import Event

from fastapi.testclient import TestClient
import pytest

from backend.main import app
from backend.providers import network, network_mailbox as mailbox
from backend.vendor.fireball_network import server
from backend.vendor.fireball_network.store import Conflict, Store


@pytest.fixture(scope="module")
def pki(tmp_path_factory):
    native = Path("C:/Program Files/Git/mingw64/bin/openssl.exe")
    exe = str(native) if os.name == "nt" and native.is_file() else shutil.which("openssl")
    if not exe:
        pytest.skip("The temporary TLS issuer requires the OpenSSL CLI")
    root = tmp_path_factory.mktemp("test-pki")
    conf = root / "openssl.cnf"
    conf.write_text("[req]\ndistinguished_name=dn\n[dn]\n", encoding="ascii")

    def run(*args):
        subprocess.run([exe, *args], cwd=root, env=dict(os.environ, OPENSSL_CONF=str(conf)),
                       stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=10)

    def request(name, *args):
        run("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
            "-nodes", "-keyout", name + ".key", "-subj", "/CN=" + name, *args)

    request("issuer", "-x509", "-days", "1", "-out", "issuer.pem",
            "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign",
            "-addext", "subjectKeyIdentifier=hash")
    pins = {}
    for serial, name in enumerate(("HUB", "ALICE"), 2):
        request(name, "-out", name + ".csr")
        usage = "serverAuth" if name == "HUB" else "clientAuth"
        (root / "ext").write_text(f"basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n"
                                  f"extendedKeyUsage={usage}\nsubjectAltName=DNS:hub.test\n"
                                  "authorityKeyIdentifier=keyid\nsubjectKeyIdentifier=hash\n")
        run("x509", "-req", "-in", name + ".csr", "-CA", "issuer.pem", "-CAkey", "issuer.key",
            "-set_serial", str(serial), "-days", "1", "-out", name + ".pem", "-extfile", "ext")
        der = ssl.PEM_cert_to_DER_cert((root / (name + ".pem")).read_text("ascii"))
        pins[name] = hashlib.sha256(der).hexdigest()
    return root, pins


@pytest.fixture
def station(tmp_path, monkeypatch):
    monkeypatch.setattr(network, "ROOT", tmp_path / "local")
    monkeypatch.setattr(mailbox, "_links", {})
    monkeypatch.setattr(mailbox, "_reviews", {})
    monkeypatch.delenv("SKYWAVE_MAILBOX_CONFIG", raising=False)
    return Store.at(network.ROOT, "ALICE")


@pytest.fixture
def configured(station, tmp_path, monkeypatch, pki):
    root, pins = pki
    for filename in ("issuer.pem", "ALICE.pem", "ALICE.key", "HUB.pem", "HUB.key"):
        shutil.copyfile(root / filename, tmp_path / filename)
    for call, peer in (("ALICE", "HUB"), ("HUB", "ALICE")):
        policy = dict(sha256=pins[peer], topics=["skywave/general", "test/weather"])
        cfg = dict(ca="issuer.pem", cert=call + ".pem", key=call + ".key", peers={peer: policy})
        (tmp_path / (call + ".json")).write_text(json.dumps(cfg))
    path = tmp_path / "mailbox.json"
    with socket.create_server(("127.0.0.1", 0)) as listener:
        listener.settimeout(4)
        settings = dict(config="ALICE.json", hostname="hub.test", address="127.0.0.1",
                        port=listener.getsockname()[1], max_bytes=8192)
        path.write_text(json.dumps({"ALICE": {"HUB": settings}}))
        monkeypatch.setenv("SKYWAVE_MAILBOX_CONFIG", str(path))
        yield listener, path


def _args(summary):
    return {k: summary[k] for k in ("peer", "confirmation", "review", "revision")}


def _api(op, *, code=200, **kwargs):
    base = "http://127.0.0.1:18766"
    client = TestClient(app, base_url=base, client=("127.0.0.1", 43001),
                        headers={"x-signal-lab": "network", "origin": base, "sec-fetch-site": "same-origin"})
    response = client.post("/api/network/station", json=dict(op=op, station="ALICE", **kwargs))
    assert response.status_code == code, response.text[:100]
    assert all(secret not in response.text for secret in
               ["do not display", ".key", ".pem", "hub.test", "127.0.0.1", ".json"])
    return response.json().get("result")


def test_opt_in_only_and_no_peer_injection(station):
    assert _api("mailbox_peers") == {"configured": False, "peers": []}
    _api("mailbox_preview", peer="HUB", code=422)
    _api("mailbox_peers", config="bad", code=422)
    _api("mailbox_poll", peer="HUB", address="127.0.0.1", code=422)


def test_tls_poll_delivers_only_authorized_messages_and_receipts(station, configured, tmp_path):
    listener, _ = configured
    remote = Store.at(tmp_path / "remote", "HUB")
    endpoint = server.Endpoint(remote, tmp_path / "HUB.json", server=True, timeout=3)
    first = station.queue(dict(kind="dm", to="HUB", body="do not display"))
    station.queue(dict(kind="mail", to="BOB", body="another recipient"))
    station.queue(dict(kind="post", topic="skywave/general", body="Channel update"))
    remote.queue(dict(kind="mail", to="ALICE", body="reply"))
    assert _api("mailbox_peers") == dict(configured=True, peers=["HUB"])
    assert not mailbox.mailbox_peers(Store.at(network.ROOT, "OTHER"))["configured"]
    summary = _api("mailbox_preview", peer="HUB")
    assert summary["topics"] == ["skywave/general"]
    assert summary["messages"] == 2 and summary["receipts"] == 0
    assert summary["wire_bytes"] > first["wire_bytes"] and not summary["truncated"]
    assert summary["confirmation"] == "ALICE -> HUB"
    assert not summary["accept_relay"] and not summary["trust_relay"]
    assert first["id"] not in json.dumps(summary)
    with station.transaction(write=False) as db:
        assert not db.execute("SELECT 1 FROM bundle_tx").fetchone()
    listener.settimeout(.05)
    with pytest.raises(TimeoutError):
        listener.accept()
    listener.settimeout(4)

    def respond():
        conn, _ = listener.accept()
        with conn:
            return endpoint.respond(conn)

    with ThreadPoolExecutor(1) as workers:
        future = workers.submit(respond)
        result = _api("mailbox_poll", **_args(summary))
        assert future.result(timeout=5)["received"] == 2
        assert result["acked"] == 2 and result["receipts"] == result["received"] == 1
        assert {m["body"] for m in remote.snapshot()["messages"]} == {
            "do not display", "reply", "Channel update"}
        assert station.snapshot()["messages"][0]["status"] == "delivered"
        _api("mailbox_poll", code=409, **_args(summary))
        summary = _api("mailbox_preview", peer="HUB")
        assert summary["receipts"] == 1 and not summary["messages"]
        future = workers.submit(respond)
        _api("mailbox_poll", **_args(summary))
        assert future.result(timeout=5)["receipts"] == 1
    assert remote.snapshot()["messages"][0]["status"] == "delivered"


@pytest.mark.parametrize("change", ["config", "policy", "cert", "key", "ca", "revision", "time"])
def test_stale_or_modified_review_rejected_before_connect(station, configured, monkeypatch, change):
    listener, path = configured
    args = _args(mailbox.mailbox_preview(station, "HUB"))
    monkeypatch.setattr(server.Endpoint, "poll", lambda *a, **kw: pytest.fail("Unreviewed contact"))
    if change == "revision":
        station.queue(dict(kind="dm", to="HUB", body="new"))
    elif change == "time":
        monkeypatch.setattr(mailbox, "monotonic", lambda: float("inf"))
    else:
        doc = path.parent / dict(config=path.name, policy="ALICE.json", cert="ALICE.pem",
                                 key="ALICE.key", ca="issuer.pem")[change]
        doc.write_bytes(doc.read_bytes() + b"\n")
    with pytest.raises(Conflict):
        mailbox.mailbox_poll(station, **args)


def test_invalid_confirmation_and_wrong_station_never_contact(station, configured, tmp_path, monkeypatch):
    monkeypatch.setattr(server.Endpoint, "poll", lambda *a, **kw: pytest.fail("Unconfirmed contact"))
    args = _args(mailbox.mailbox_preview(station, "HUB"))
    for fields in (dict(confirmation="ALICE -> OTHER"), dict(revision=True), dict(review=[])):
        _api("mailbox_poll", code=422, **{**args, **fields})
    _api("mailbox_poll", code=422, **args, hostname="override")
    with pytest.raises(Conflict):
        mailbox.mailbox_poll(Store.at(tmp_path / "other", "ALICE"), **args)
    _api("mailbox_poll", code=409, **args)


def test_revision_changed_during_handshake_blocks_export(station, configured, monkeypatch):
    args = _args(mailbox.mailbox_preview(station, "HUB"))

    def change_and_export(endpoint, peer, *a, **kw):
        station.queue(dict(kind="dm", to="HUB", body="late addition"))
        server._export(endpoint.store, endpoint.peers[peer], 8192)
        pytest.fail("Export included unreviewed data")

    monkeypatch.setattr(server.Endpoint, "poll", change_and_export)
    with pytest.raises(Conflict):
        mailbox.mailbox_poll(station, **args)
    with station.transaction(write=False) as db:
        assert not db.execute("SELECT 1 FROM bundle_tx").fetchone()


def test_errors_are_sanitized_and_confirmation_consumed(station, configured, monkeypatch):
    def failed(*args, **kwargs):
        raise ssl.SSLError("do not display ALICE.key hub.test")

    monkeypatch.setattr(server.Endpoint, "poll", failed)
    args = _args(_api("mailbox_preview", peer="HUB"))
    _api("mailbox_poll", code=503, **args)
    _api("mailbox_poll", code=409, **args)
    configured[1].parent.joinpath("ALICE.key").unlink()
    _api("mailbox_preview", code=503, peer="HUB")


def test_invalid_host_configuration_rejected_without_contact(station, tmp_path, monkeypatch):
    path = tmp_path / "mailbox.json"
    monkeypatch.setenv("SKYWAVE_MAILBOX_CONFIG", str(path))
    _api("mailbox_peers", code=503)
    defaults = dict(config="alice.json", hostname="hub.test", address="127.0.0.1",
                    port=7943, max_bytes=8192)
    for bad in (dict(address="hub.test"), dict(address="0.0.0.0"), dict(address="ff02::1"),
                dict(port=True), dict(port=65536), dict(max_bytes=1023), dict(hostname="bad/path"),
                dict(plaintext=True)):
        path.write_text(json.dumps({"ALICE": {"HUB": {**defaults, **bad}}}))
        _api("mailbox_peers", code=503)
    path.write_text('{"ALICE": {}, "ALICE": {}}')
    _api("mailbox_peers", code=503)


def _link_args():
    return {**_args(_api("mailbox_preview", peer="HUB")), "confirmation": "LINK ALICE -> HUB 15 MIN"}


def _start():
    grant = _api("mailbox_link_start", **_link_args())
    assert set(grant) == {"station", "peer", "session", "expires_in"}
    assert grant["station"] == "ALICE" and grant["peer"] == "HUB"
    assert grant["expires_in"] == 900 and len(grant["session"]) == 32
    return dict(peer="HUB", session=grant["session"])


def test_live_tls_only_polls_on_request_and_carries_new_mail(station, configured, tmp_path):
    listener, path = configured
    remote = Store.at(tmp_path / "remote", "HUB")
    endpoint = server.Endpoint(remote, tmp_path / "HUB.json", server=True, timeout=3)
    grant = _start()
    listener.settimeout(.05)
    with pytest.raises(TimeoutError):
        listener.accept()
    listener.settimeout(4)

    def respond():
        conn, _ = listener.accept()
        with conn:
            return endpoint.respond(conn)

    with ThreadPoolExecutor(1) as workers:
        station.queue(dict(kind="dm", to="HUB", body="late DM"))
        station.queue(dict(kind="mail", to="BOB", body="stay local"))
        remote.queue(dict(kind="dm", to="ALICE", body="do not display"))
        future = workers.submit(respond)
        first = _api("mailbox_link_poll", **grant)
        assert future.result(timeout=5)["received"] == 1
        assert set(first) == {"station", "peer", "sent_bytes", "received_bytes", "received", "acked",
                              "relayed", "receipts", "duplicates", "partial_files", "partial_bytes",
                              "partial_total_bytes"}
        assert first["received"] == first["receipts"] == 1
        station.queue(dict(kind="mail", to="HUB", body="new mail"))
        station.queue(dict(kind="post", topic="skywave/general", body="allowed topic"))
        future = workers.submit(respond)
        second = _api("mailbox_link_poll", **grant)
        result = future.result(timeout=5)
        assert result["receipts"] == second["receipts"] == 1
        assert result["received"] == 2
    assert {m["body"] for m in remote.snapshot()["messages"]} == {
        "do not display", "new mail", "late DM", "allowed topic"}
    assert station.snapshot()["messages"][1]["status"] == "queued"
    path.unlink()  # stopping must work even after the operator removes the configuration
    assert _api("mailbox_link_stop", **grant) == dict(station="ALICE", peer="HUB", stopped=True)
    _api("mailbox_link_poll", code=409, **grant)
    listener.settimeout(.05)
    with pytest.raises(TimeoutError):
        listener.accept()


def test_live_review_exact_confirmation_and_bounded_requests(station, configured, monkeypatch):
    monkeypatch.setattr(server.Endpoint, "poll", lambda *a, **kw: pytest.fail("Unexpected contact"))
    review = _link_args()
    for change in ({"confirmation": "ALICE -> HUB"}, {"confirmation": "LINK ALICE -> HUB 15 MIN "},
                   {"revision": True}, {"ttl": 901}, {"review": []}):
        _api("mailbox_link_start", code=422, **{**review, **change})
    _api("mailbox_poll", code=422, **review)
    grant = _api("mailbox_link_start", **review)
    _api("mailbox_link_start", code=409, **review)
    _api("mailbox_poll", code=409, **{**review, "confirmation": "ALICE -> HUB"})
    for op in ("mailbox_link_poll", "mailbox_link_stop"):
        _api(op, peer="HUB", code=422)
        _api(op, peer="HUB", session=[], code=422)
        _api(op, peer="HUB", session=grant["session"], address="127.0.0.1", code=422)
        _api(op, peer="OTHER", session=grant["session"], code=409)
    _api("mailbox_link_stop", peer="HUB", session=grant["session"])


@pytest.mark.parametrize("change", ["queue", "revision", "policy", "time"])
def test_link_start_rejects_stale_one_use_reviews(station, configured, monkeypatch, change):
    monkeypatch.setattr(server.Endpoint, "poll", lambda *a, **kw: pytest.fail("Unexpected contact"))
    args = _link_args()
    if change == "queue":
        station.queue(dict(kind="dm", to="HUB", body="requires a fresh review"))
    elif change == "revision":
        args["revision"] += 1
    elif change == "policy":
        configured[1].parent.joinpath("ALICE.json").write_bytes(b"{}")
    else:
        monkeypatch.setattr(mailbox, "monotonic", lambda: float("inf"))
    _api("mailbox_link_start", code=409, **args)
    assert not mailbox._links and not mailbox._reviews


@pytest.mark.parametrize("change", ["relay", "route", "new_topic", "leave", "config", "policy",
                                    "cert", "key", "ca", "monotonic", "wall"])
def test_link_scope_and_both_expiry_clocks_fail_closed(station, configured, monkeypatch, change):
    monkeypatch.setattr(server.Endpoint, "poll", lambda *a, **kw: pytest.fail("Unexpected contact"))
    monkeypatch.setattr(mailbox, "monotonic", lambda: 10)
    station.clock = lambda: 1800000000
    summary = mailbox.mailbox_preview(station, "HUB")
    result = mailbox.mailbox_link_start(station, **{**_args(summary), "confirmation": "LINK ALICE -> HUB 15 MIN"})
    if change == "relay":
        station.configure(relay=True)
    elif change == "route":
        station.configure(destination="*", via="HUB")
    elif change == "new_topic":
        station.topic("test/weather", join=True)
    elif change == "leave":
        station.topic("skywave/general", join=False)
    elif change == "monotonic":
        monkeypatch.setattr(mailbox, "monotonic", lambda: 910)
    elif change == "wall":
        station.clock = lambda: 1800000900
    else:
        folder = configured[1].parent
        doc = folder / dict(config="mailbox.json", policy="ALICE.json", cert="ALICE.pem",
                            key="ALICE.key", ca="issuer.pem")[change]
        doc.write_bytes(doc.read_bytes() + b"\n")
    with pytest.raises(Conflict):
        mailbox.mailbox_link_poll(station, "HUB", session=result["session"])
    assert not mailbox._links


def test_failed_live_poll_is_sanitized_and_invalidates_grant(configured, monkeypatch):
    grant = _start()

    def failed(*args, **kwargs):
        raise ssl.SSLError("do not display ALICE.key hub.test " + grant["session"])

    monkeypatch.setattr(server.Endpoint, "poll", failed)
    _api("mailbox_link_poll", code=503, **grant)
    _api("mailbox_link_poll", code=409, **grant)
    assert not mailbox._links


def test_new_link_replaces_previous_and_is_bound_to_profile_path(station, configured, tmp_path, monkeypatch):
    monkeypatch.setattr(server.Endpoint, "poll", lambda *a, **kw: pytest.fail("Unexpected contact"))
    old, new = _start(), _start()
    assert old != new and len(mailbox._links) == 1
    _api("mailbox_link_poll", code=409, **old)
    other = Store.at(tmp_path / "other", "ALICE")
    with pytest.raises(Conflict):
        mailbox.mailbox_link_poll(other, **new)
    with pytest.raises(Conflict):
        mailbox.mailbox_link_stop("BOB", station.path, **new)
    mailbox.mailbox_link_stop(station.call, station.path, **new)


@pytest.mark.parametrize("change", ["policy", "credentials", "stop"])
def test_recheck_before_export_and_no_overlapping_poll(station, configured, monkeypatch, change):
    grant = _start()
    station.queue(dict(kind="dm", to="HUB", body="do not display"))
    arrived, resume = Event(), Event()

    def poll(endpoint, peer, *a, **kw):
        arrived.set()
        assert resume.wait(4)
        server._export(endpoint.store, endpoint.peers[peer], 8192)
        pytest.fail("Unapproved export")

    monkeypatch.setattr(server.Endpoint, "poll", poll)
    with ThreadPoolExecutor(1) as workers:
        pending = workers.submit(mailbox.mailbox_link_poll, station, **grant)
        assert arrived.wait(4)
        try:
            with pytest.raises(Conflict, match="already running"):
                mailbox.mailbox_link_poll(station, **grant)
            if change == "stop":
                _api("mailbox_link_stop", **grant)
            elif change == "policy":
                station.configure(destination="BOB", via="HUB")
            else:
                configured[1].parent.joinpath("ALICE.key").unlink()
        finally:
            resume.set()
        with pytest.raises(Conflict):
            pending.result(timeout=5)
    with station.transaction(write=False) as db:
        assert not db.execute("SELECT 1 FROM bundle_tx").fetchone()
    assert not mailbox._links


def test_stop_during_write_rolls_back_import_transaction(station, configured, monkeypatch):
    grant = _start()

    def poll(endpoint, peer, *a, **kw):
        with endpoint.store.transaction() as db:
            db.execute("INSERT INTO contacts(call) VALUES ('NEW')")
            _api("mailbox_link_stop", **grant)
        pytest.fail("Revoked transfer committed")

    monkeypatch.setattr(server.Endpoint, "poll", poll)
    with pytest.raises(Conflict):
        mailbox.mailbox_link_poll(station, **grant)
    assert not station.snapshot()["contacts"]


def _empty_poll(sender):
    return dict(sender=sender, sent_bytes=1, received_bytes=1, received=0, acked=0, relayed=0,
                receipts=0, duplicates=0, partial_files=0, partial_bytes=0, partial_total_bytes=0)


def test_success_does_not_extend_link_or_its_socket_deadline(station, configured, monkeypatch):
    times = []

    def success(endpoint, peer, *args, **kwargs):
        times.append(endpoint.timeout)
        return _empty_poll(peer)

    elapsed = 0
    monkeypatch.setattr(server.Endpoint, "poll", success)
    monkeypatch.setattr(mailbox, "monotonic", lambda: elapsed)
    grant = _start()
    for elapsed in (0, 899):
        _api("mailbox_link_poll", **grant)
    elapsed = 900
    _api("mailbox_link_poll", code=409, **grant)
    assert times == [15, 1]
    assert not mailbox._links


def test_distinct_station_grants_are_independent(station, configured, monkeypatch):
    path = configured[1]
    config = json.loads(path.read_bytes())
    config["BOB"] = config["ALICE"]
    path.write_text(json.dumps(config))
    bob = Store.at(network.ROOT, "BOB")
    approved = _start()
    args = _args(mailbox.mailbox_preview(bob, "HUB"))
    args["confirmation"] = "LINK BOB -> HUB 15 MIN"
    other = mailbox.mailbox_link_start(bob, **args)
    assert len(mailbox._links) == 2

    def poll(endpoint, peer, *args, **kwargs):
        if endpoint.store.call == "ALICE":
            result = mailbox.mailbox_link_poll(bob, peer, session=other["session"])
            assert result["station"] == "BOB"
        return _empty_poll(peer)

    monkeypatch.setattr(server.Endpoint, "poll", poll)
    mailbox.mailbox_link_poll(station, **approved)
    _api("mailbox_link_stop", **approved)
    assert list(mailbox._links) == [other["session"]]
