"""Dedicated desks use the station contract without the dashboard or external services."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest

import app as launcher
from backend import mail_app, network_practice
from backend.providers import config_store, network
from backend.providers.wx_bundle import encode_wx_grid_v2

URL = "http://127.0.0.1:8766"
STATION = "/api/network/station"
CONFIG = "SKYWAVE_MAILBOX_CONFIG"


@pytest.fixture(autouse=True)
def isolated(monkeypatch, tmp_path):
    monkeypatch.setattr(network, "ROOT", tmp_path / "saved")
    monkeypatch.setattr(config_store, "CONFIG_PATH", tmp_path / "config.json")
    monkeypatch.setenv(CONFIG, str(tmp_path / "operator.json"))
    monkeypatch.delenv("HF_FIREBALL_PYTHON", raising=False)
    monkeypatch.setattr(mail_app, "DIST", tmp_path / "dist")
    connect = socket.socket.connect

    def local_only(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6):
            assert address[0] in ("127.0.0.1", "::1")
        return connect(sock, address)

    monkeypatch.setattr(socket.socket, "connect", local_only)


def client(app):
    return TestClient(app, base_url=URL, client=("127.0.0.1", 43001),
                      headers={"x-signal-lab": "network", "origin": URL})


def request(c, op, station="", **fields):
    response = c.post(STATION, json=dict(op=op, station=station, **fields))
    assert response.status_code == 200, response.text[:256]
    assert response.headers["cache-control"] == "no-store"
    return response.json()["result"]


def test_headless_keyboard_exit_completes_cleanly(monkeypatch):
    def interrupt(_):
        raise KeyboardInterrupt()
    monkeypatch.setattr(launcher.uvicorn.Server, "run", interrupt)
    assert launcher.main(["--server-only", "--network-lab"]) == 0


def test_import_standalone_does_not_load_dashboard():
    # A clean process is needed because unrelated tests import the dashboard.
    subprocess.run([sys.executable, "-B", "-c",
                    "import sys; from backend.mail_app import create_app; "
                    "create_app(practice=True); create_app(); assert 'backend.main' not in sys.modules"],
                   cwd=Path(__file__).resolve().parents[1], check=True, timeout=20)


def test_saved_desk_reads_only_callsign_and_units_without_creating_files():
    with client(mail_app.create_app()) as c:
        empty = dict(callsign="", units="imperial", practice=False, hub=False)
        assert request(c, "desk") == empty
        assert not config_store.CONFIG_PATH.exists() and not network.ROOT.exists()
        for settings in ("{", "null", '{"callsign":42,"units":"bad"}'):
            config_store.CONFIG_PATH.write_text(settings)
            assert request(c, "desk") == empty
        units = {k: values[0] for k, values in config_store.UNIT_CHOICES.items()}
        config_store.CONFIG_PATH.write_text(json.dumps(dict(callsign="test1", units=units, private="hidden")))
        assert request(c, "desk") == {**empty, "callsign": "TEST1", "units": units}
        body = dict(op="desk", station="")
        assert c.post(STATION, json=body, headers={"origin": "https://example.invalid"}).status_code == 403
        assert c.post(STATION, json=body, headers={"x-signal-lab": ""}).status_code == 403
        assert c.post(STATION, json={**body, "station": "TEST1"}).status_code == 422
        assert not network.ROOT.exists()
        request(c, "open", "TEST1")
    with client(mail_app.create_app()) as c:
        assert request(c, "profiles")["profiles"] == ["TEST1"]


def test_restricted_static_routes_and_weather_decode():
    dist = mail_app.DIST
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("dashboard")
    (dist / "skywave.svg").write_text("<svg/>")
    (dist / "assets" / "mail-J3_6.js").write_text("example")
    (dist / "assets" / "private.json").write_text("private")
    with client(mail_app.create_app()) as c:
        assert c.get("/api/health").json() == {"status": "ok"}
        assert c.get("/").status_code == 503
        (dist / "mail.html").write_text("desk")
        page = c.get("/")
        assert page.text == "desk" and "connect-src 'self'" in page.headers["content-security-policy"]
        assert c.get("/skywave.svg").text == "<svg/>"
        assert c.get("/assets/mail-J3_6.js").text == "example"
        for path in ("/index.html", "/assets/private.json", "/assets/..%5Cskywave.svg",
                     "/api/dashboard", "/api/config", "/api/rig/status", "/api/fireball/status",
                     "/openapi.json", "/docs"):
            assert c.get(path).status_code == 404, path
        assert c.post("/api/hf-rx/ingest", json={}).status_code == 404
        wire = encode_wx_grid_v2({}, {})["wire_b64"]
        assert c.post("/api/wx-bundle/decode", json={"wire_b64": wire}).json()["crc_ok"]
        assert c.post("/api/wx-bundle/decode", json={"wire_b64": "invalid!"}).status_code == 400


def test_hf_only_desk_has_no_station_lifespan_or_routes(monkeypatch):
    dist = mail_app.DIST
    dist.mkdir()
    (dist / "mail.html").write_text("desk")
    monkeypatch.setattr(network_practice, "practice", lambda: pytest.fail("No practice stations"))
    with client(mail_app.create_hf_app()) as c:
        assert c.get("/").status_code == 503
        (dist / "hf.html").write_text("lab")
        page = c.get("/")
        assert page.text == "lab" and "connect-src 'self'" in page.headers["content-security-policy"]
        assert c.get("/api/health").json() == {"status": "ok"}
        assert c.post("/api/hf-bench/status", json={}).status_code == 200
        for path in (STATION, "/api/wx-bundle/decode", "/api/hf-rx/ingest"):
            assert c.post(path, json={}).status_code == 404
        for path in ("/mail.html", "/api/rig/status", "/api/config", "/api/dashboard", "/docs"):
            assert c.get(path).status_code == 404
        assert not config_store.CONFIG_PATH.exists() and not network.ROOT.exists()


def test_hf_only_launcher(monkeypatch):
    config = []
    monkeypatch.setattr(launcher.uvicorn.Server, "run", lambda server: config.append(server.config))
    assert launcher.main(["--hf-bench", "--server-only"]) == 0
    cfg, = config
    assert cfg.port == 8768 and cfg.host == "127.0.0.1"
    assert cfg.app.title == "Skywave HF bench" and not cfg.proxy_headers
    for args in (["--host", "0.0.0.0"], ["--network-lab"], ["--mail"], ["--port", "65536"]):
        with pytest.raises(SystemExit) as error:
            launcher.main(["--hf-bench", *args])
        assert error.value.code == 2


@pytest.mark.parametrize("hub", [False, True])
def test_practice_isolated_for_full_lifetime(monkeypatch, hub):
    root, config = network.ROOT, os.environ[CONFIG]
    config_store.CONFIG_PATH.write_text('{"callsign":"REAL","units":"metric"}')
    with client(mail_app.create_app()) as c:
        request(c, "open", "REAL")
    if not hub:
        monkeypatch.setattr(network_practice, "_openssl", lambda: None)
    elif not network_practice._openssl():
        pytest.skip("Optional OpenSSL unavailable")

    app = mail_app.create_app(practice=True)
    # No fallback to permanent data even if an ASGI host disables lifespan.
    assert client(app).post(STATION, json={"op": "profiles", "station": ""}).status_code == 503
    with client(app) as c:
        temporary = network.ROOT
        assert temporary != root
        assert os.getenv(CONFIG) != config
        data = request(c, "desk")
        if hub and not data["hub"]:
            pytest.skip("Host lacks optional practice TLS support")
        assert data == dict(callsign="FIELD1", units="imperial", practice=True, hub=hub)
        assert request(c, "profiles")["profiles"] == ["FIELD1", "FIELD2"]
        assert request(c, "mailbox_peers", "FIELD1") == dict(configured=hub, peers=["HUB"] if hub else [])
        assert request(c, "unread", "FIELD1")["mail"] >= 1
        request(c, "open", "NEW")
        with monkeypatch.context() as m:
            m.setenv(CONFIG, config)
            assert c.post(STATION, json={"op": "mailbox_peers", "station": "FIELD1"}).status_code == 503
    assert not temporary.exists()
    assert network.ROOT == root and network.PRACTICE_HUB is None and os.getenv(CONFIG) == config
    assert client(app).post(STATION, json={"op": "profiles", "station": ""}).status_code == 503
    with client(mail_app.create_app()) as c:
        assert request(c, "profiles")["profiles"] == ["REAL"]
        assert request(c, "desk")["callsign"] == "REAL"


def test_invalid_practice_setup_fails_closed(monkeypatch):
    root, config = network.ROOT, os.environ[CONFIG]
    root.mkdir()

    @contextmanager
    def broken():
        assert CONFIG not in os.environ
        yield SimpleNamespace(root=root, hub=False, config=None)

    monkeypatch.setattr(network_practice, "practice", broken)
    app = mail_app.create_app(practice=True)
    with pytest.raises(RuntimeError, match="Invalid practice"):
        with client(app):
            pytest.fail("Unexpected fallback")
    assert network.ROOT == root and os.getenv(CONFIG) == config and network.PRACTICE_HUB is None
    assert client(app).post(STATION, json={"op": "open", "station": "FIELD1"}).status_code == 503
    assert not list(root.iterdir())


@pytest.mark.parametrize("args,port", [
    ([], 8765), (["--mail"], 8766), (["--network-lab"], 8767),
    (["--network-lab", "--port", "19000"], 19000), (["--mail", "--port", "19001"], 19001),
])
def test_launcher(monkeypatch, args, port):
    calls = []
    monkeypatch.setattr(launcher.uvicorn.Server, "run", lambda server: calls.append(server.config))
    assert launcher.main([*args, "--server-only"]) == 0
    assert len(calls) == 1
    cfg = calls[0]
    assert cfg.port == port and cfg.host == "127.0.0.1"
    if not args:
        assert cfg.app == "backend.main:app"
    else:
        assert not cfg.proxy_headers and cfg.lifespan == "on"
        monkeypatch.setattr(network_practice, "_openssl", lambda: None)
        with client(cfg.app) as c:
            assert request(c, "desk")["practice"] == ("--network-lab" in args)


@pytest.mark.parametrize("args", [
    ["--mail", "--network-lab"], ["--mail", "--host", "0.0.0.0"],
    ["--network-lab", "--host", "localhost"], ["--mail", "--port", "0"],
])
def test_invalid_launcher_options(args):
    with pytest.raises(SystemExit) as error:
        launcher.main(args)
    assert error.value.code == 2


def test_browser_never_opens_a_different_server_on_occupied_port(monkeypatch):
    monkeypatch.setattr(launcher.uvicorn.Server, "run", lambda server: None)
    monkeypatch.setattr(launcher, "_wait_for_server", lambda *a: pytest.fail("Unexpected external probe"))
    monkeypatch.setattr(launcher.webbrowser, "open", lambda *a: pytest.fail("Unexpected browser launch"))
    assert launcher.main(["--network-lab", "--web"]) == 1


@pytest.mark.parametrize("web", [False, True])
def test_desk_windows_use_the_bound_url_and_wait_for_cleanup(monkeypatch, web):
    events = []
    servers = []

    def run(server):
        servers.append(server)
        server.started = True
        deadline = time.monotonic() + 5
        while not server.should_exit and time.monotonic() < deadline:
            time.sleep(.01)
        if server.should_exit:
            events.append("shutdown")

    def browser(url):
        events.append(url)
        servers[0].should_exit = True

    monkeypatch.setattr(launcher.uvicorn.Server, "run", run)
    monkeypatch.setattr(launcher, "_wait_for_server", lambda *a: pytest.fail("Unexpected proxy probe"))
    monkeypatch.setattr(launcher.webbrowser, "open", browser)
    monkeypatch.setitem(sys.modules, "webview", SimpleNamespace(
        create_window=lambda **kw: events.append(kw["url"]),
        start=lambda **kw: events.append("native"),
    ))
    assert launcher.main(["--mail", "--web"] if web else ["--mail"]) == 0
    assert events == ([URL, "shutdown"] if web else [URL, "native", "shutdown"])
