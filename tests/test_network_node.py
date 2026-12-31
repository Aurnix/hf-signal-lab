"""Skywave displays a station's last file worker report without running a poll."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.providers import network
from backend.providers.network_node import node_status
from backend.vendor.fireball_network.node import Node
from backend.vendor.fireball_network.store import Store


def put_report(path: Path, report):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS health(id INTEGER PRIMARY KEY, report TEXT)")
        db.execute("INSERT OR REPLACE INTO health VALUES(1,?)", (json.dumps(report),))


def peer(**overrides):
    return dict(dict(consumed=0, published=0, wire_bytes=0, received=0, acked=0, relayed=0,
                     receipts=0, duplicates=0, skipped=0, quarantined=0, errors=[]), **overrides)


def report(**overrides):
    return dict(dict(schema="fireball.node.v1", station="A1", peers={"B2": peer()},
                     time=1800000000, ok=True), **overrides)


def test_absent_and_invalid_station_never_create_storage(tmp_path):
    missing = tmp_path / "network"
    assert node_status(missing, "A1") == {"state": "missing"}
    with pytest.raises(ValueError):
        node_status(missing, "../bad")
    assert not missing.exists()


def test_station_operation_ignores_user_supplied_paths_peers_and_commands(tmp_path, monkeypatch):
    root = tmp_path / "private"
    other = tmp_path / "alternate"
    other.mkdir()
    monkeypatch.setattr(network, "ROOT", root)
    request = dict(op="node_status", station="A1", root=str(other), peer="B2", spool=str(other), once=True)
    app = FastAPI()
    app.include_router(network.router)
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 43001))
    url = "/api/network/station"
    headers = {"x-signal-lab": "network", "sec-fetch-site": "same-origin"}
    assert client.post(url, json=request).status_code == 403
    assert client.post(url, json=request, headers=headers).status_code == 404
    Store.at(root, "A1")
    monkeypatch.setattr(network, "_profile", lambda *_a, **_kw: pytest.fail("Status must not open a station"))
    put_report(other / "node-A1.sqlite3", report())
    assert client.post(url, json=request, headers=headers).json()["result"] == {"state": "missing"}
    put_report(root / "node-A1.sqlite3", report(peers={"C3": peer()}))
    response = client.post(url, json=request, headers=headers)
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["result"]["peers"][0]["call"] == "C3"
    assert not (root / "spool").exists()
    assert not (other / "to-B2").exists()


def test_real_poll_is_scoped_read_only_and_does_not_consume_the_reply(tmp_path):
    a, b = Store.at(tmp_path, "A1/P"), Store.at(tmp_path, "B2")
    sender = Node(a, ["B2"])
    receiver = Node(b, ["A1/P"])
    a.queue(dict(kind="dm", to="B2", body="private message"))
    poll = sender.poll()
    outbound_size = next(sender.drop("B2").outbox.glob("*.fbn")).stat().st_size
    receiver.poll()
    # A return file is waiting. Looking at either status cannot ingest it.
    files = list(sender.drop("B2").inbox.glob("*.fbn"))
    assert len(files) == 1
    before = sender.state.read_bytes(), sender.state.stat().st_mtime_ns
    sent = node_status(tmp_path, "a1/p")
    assert sent["state"] == "ready" and sent["time"] == poll["time"]
    assert sent["peers"][0]["published"] == 1
    assert sent["peers"][0]["call"] == "B2"
    assert sent["peers"][0]["wire_bytes"] == outbound_size
    assert "private message" not in json.dumps(sent)
    assert node_status(tmp_path, "B2")["peers"][0]["received"] == 1
    assert node_status(tmp_path, "A1") == {"state": "missing"}
    assert before == (sender.state.read_bytes(), sender.state.stat().st_mtime_ns)
    assert files[0].is_file()
    sender.poll()
    assert node_status(tmp_path, "A1/P")["peers"][0]["receipts"] == 1


def test_sensitive_worker_diagnostics_and_extra_fields_never_reach_web(tmp_path):
    private = "secret name and file path"
    bad = peer(errors=[private], rejected=[dict(file=private, reason=private)], quarantined=1,
               filename=private, raw_data=private)
    put_report(tmp_path / "node-A1.sqlite3",
               report(spool=private, topics=[private], peers={"B2": peer(), "C3": bad}, ok=False))
    current = node_status(tmp_path, "A1")
    assert set(current) == {"state", "time", "peers"}
    assert current["peers"] == [dict(peer(errors=1, quarantined=1), call="C3"), dict(peer(errors=0), call="B2")]
    assert private not in json.dumps(current)


@pytest.mark.parametrize("bad", [
    [], None, report(schema="new"), report(station="B2"), report(time=True), report(time=-1),
    report(time=10**17), report(peers={}), report(peers={"A1": peer()}),
    report(peers={"file.ext": peer()}), report(peers={"../A": peer()}), report(peers={"B2": {}}),
    report(peers={"B2": peer(receipts=False)}), report(peers={"B2": peer(errors="path")}),
    report(peers={"B2": peer(relayed=-1)}), report(peers={"B2": peer(skipped=1)}),
    report(peers={"B2": peer(received=1.5)}), report(peers={"B2": peer(received="secret")}),
    report(peers={"B2": peer(consumed=65)}), report(peers={"B2": peer(wire_bytes=9)}),
])
def test_rejects_other_profiles_and_malformed_snapshots(tmp_path, bad):
    put_report(tmp_path / "node-A1.sqlite3", bad)
    assert node_status(tmp_path, "A1") == {"state": "invalid"}


def test_storage_errors_are_generic_and_distinct_from_no_report(tmp_path):
    path = tmp_path / "node-A1.sqlite3"
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE TABLE health(id INTEGER PRIMARY KEY,report TEXT)")
    assert node_status(tmp_path, "A1") == {"state": "missing"}
    path.write_bytes(b"not a station database")
    assert node_status(tmp_path, "A1") == {"state": "unavailable"}
