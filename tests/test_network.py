"""Isolated API, storage, bundle and loopback tests. No radio or remote services."""
import base64
import os
from pathlib import Path
import uuid

from fastapi.testclient import TestClient
import pytest

from backend.main import app
from backend.providers import network as net

BASE = "http://127.0.0.1:18766"
URL = "/api/network/station"
HEADER = {"x-signal-lab": "network", "origin": BASE, "sec-fetch-site": "same-origin"}


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setattr(net, "ROOT", tmp_path / "network")
    return TestClient(app, base_url=BASE, client=("127.0.0.1", 43001), headers=HEADER)


def req(client, op, station="T1", code=200, **data):
    r = client.post(URL, json={"op": op, "station": station, **data})
    assert r.status_code == code, r.text[:300]
    if code == 200:
        assert r.headers["cache-control"] == "no-store"
        return r.json()["result"]


def test_no_unauthorized_local_access_or_side_effects(client):
    for headers in [{"origin": "null"}, {"origin": "http://elsewhere.example"},
                    {"host": "elsewhere"}, {"x-signal-lab": "fireball"},
                    {"sec-fetch-site": "cross-site"}]:
        assert client.post(URL, headers=headers, json={"op": "open", "station": "T1"}).status_code == 403
    outside = TestClient(app, base_url=BASE, client=("192.0.2.2", 41000), headers=HEADER)
    assert outside.post(URL, json={}).status_code == 403
    assert outside.get("/api/network/attachment?station=T1&id=1&index=0").status_code == 403
    assert client.post(URL, content="bad").status_code == 415
    assert client.post(URL, json=[1]).status_code == 422
    assert client.post(URL, json={"x": "x" * net._MAX_REQUEST}).status_code == 413
    req(client, "open", "../oops", code=422)
    req(client, "state", code=404)
    assert not net.ROOT.exists()


def test_drafts_revisions_flags_contacts_and_attachments(client):
    assert req(client, "unread") == {"mail": 0, "channels": 0}
    assert not net.ROOT.exists()
    req(client, "open")
    assert req(client, "node_status")["state"] == "missing"
    req(client, "open", "T2/P")
    assert req(client, "profiles")["profiles"] == ["T1", "T2/P"]
    assert req(client, "state", since=0)["station"] is None
    msg = dict(kind="mail", to="T2/P", body="Hello", subject="Schedule",
               files=[dict(name="map é.html", data=base64.b64encode(b"<b>hi</b>").decode())])
    draft = req(client, "save", id="draft", input=msg, version=0)
    req(client, "save", id="draft", input=msg, version=0, code=409)
    req(client, "delete", id="draft", version=0, code=409)
    req(client, "contact", call="T2/P", name="Operator", note="net")
    est = req(client, "estimate", input=msg, turnaround_ms=350)
    assert 0.91 < est["seconds"] < 0.92
    key = uuid.uuid4().hex
    req(client, "queue", input=msg, id=key, draft_id="draft", draft_version=4, code=409)
    for _ in range(2):
        assert req(client, "queue", input=msg, id=key, draft_id="draft",
                   draft_version=draft["version"])["wire_bytes"] == est["wire_bytes"]
    report = req(client, "sync", peer="T2/P", mode="local")
    assert report["receipts"] == report["sent"] == 1
    assert req(client, "sync", peer="T2/P", mode="local")["wire_bytes"] == 0
    s = req(client, "state")["station"]
    assert s["messages"][0]["status"] == "delivered" and not s["drafts"]
    assert s["contacts"][0]["name"] == "Operator" and s["contacts"][0]["last_heard"]
    assert req(client, "unread", "T2/P") == {"mail": 1, "channels": 0}
    req(client, "flag", "T2/P", ids=[key], flags={"read": True, "starred": True})
    assert req(client, "unread", "T2/P") == {"mail": 0, "channels": 0}
    assert req(client, "state", "T2/P")["station"]["messages"][0]["starred"]
    r = client.get("/api/network/attachment", params={"station": "T2/P", "id": key, "index": 0},
                   headers={"x-signal-lab": ""})
    assert r.content == b"<b>hi</b>" and r.headers["content-type"] == "application/octet-stream"
    assert "attachment;" in r.headers["content-disposition"] and "%C3%A9" in r.headers["content-disposition"]
    assert "sandbox" in r.headers["content-security-policy"]
    assert client.get("/api/network/attachment", params={"station": "T1", "id": key, "index": -1}).status_code == 404


def test_channel_sync_and_bundle_delivery(client):
    for call in ["T1", "T2"]:
        req(client, "open", call)
        req(client, "topic", call, topic="regional/nets", join=True, description="Schedule")
    req(client, "queue", id=uuid.uuid4().hex, input={"kind": "post", "topic": "regional/nets", "body": "Net at 12Z"})
    req(client, "queue", id=uuid.uuid4().hex, input={"kind": "dm", "to": "T2", "body": "QTH?"})
    file = req(client, "export", peer="T2", topics=["regional/nets"])
    assert file["info"] == req(client, "inspect", "T2", data=file["data"])
    assert not req(client, "state", "T2")["station"]["messages"]
    req(client, "import", "T2", peer="T3", data=file["data"], code=422)
    received = req(client, "import", "T2", peer="T1", data=file["data"])
    assert received["received"] == 2
    reply = req(client, "export", "T2", peer="T1")
    assert req(client, "import", peer="T2", data=reply["data"])["receipts"] == 1
    assert req(client, "state")["station"]["messages"][1]["status"] == "delivered"


def test_relay_and_handoff(client):
    for call in ("T1", "T2", "T3"):
        req(client, "open", call)
    req(client, "configure", destination="T3", via="T2")
    req(client, "configure", "T2", relay=True)
    key = uuid.uuid4().hex
    req(client, "queue", id=key, input={"kind": "mail", "to": "T3", "body": "Ready"})
    assert req(client, "sync", mode="local", peer="T2")["relayed"] == 1
    assert req(client, "state")["station"]["messages"][0]["status"] == "forwarded"
    assert not req(client, "state", "T2")["station"]["messages"]
    req(client, "sync", "T2", mode="local", peer="T3")
    assert req(client, "sync", mode="local", peer="T2")["receipts"] == 1
    req(client, "retry", id=key, code=422)


def test_malformed_commands_and_no_fallback(client, monkeypatch):
    req(client, "open")
    req(client, "open", "T2")
    monkeypatch.delenv("HF_FIREBALL_PYTHON", raising=False)
    req(client, "sync", peer="T2", mode="hf", code=503)
    req(client, "sync", peer="T2", mode="hf", snr_db=-10, code=422)
    req(client, "sync", peer="T2", mode="rf", code=422)
    req(client, "sync", peer="T99", mode="local", code=404)
    req(client, "configure", relay=1, code=422)
    req(client, "flag", ids=["x"], flags={"name": "x"}, code=422)
    req(client, "save", id="abc", input={"kind":"mail", "attachments": []}, code=422)
    req(client, "queue", input={"kind":"receipt"}, id=uuid.uuid4().hex, code=422)
    req(client, "contact", call=[], name="", code=422)
    req(client, "import", data="!!!!", peer="T2", code=422)
    req(client, "unknown", code=422)


def test_false_positive_modem_cannot_commit(client, monkeypatch):
    req(client, "open")
    req(client, "open", "T2")
    req(client, "queue", id=uuid.uuid4().hex, input={"kind": "dm", "to": "T2", "body": "Check"})
    monkeypatch.setattr(net, "_modem", lambda: Path("fake"))
    monkeypatch.setattr(net, "_invoke", lambda *args: {"received":"AAAA","stats":{"verified":True}})
    r = req(client, "sync", mode="hf", peer="T2")
    assert r["errors"] and not r["sent"]
    assert not req(client, "state", "T2")["station"]["messages"]
    assert req(client, "state")["station"]["messages"][0]["status"] == "failed"


def test_review_local_queue_does_not_send_or_create_profiles(client, monkeypatch):
    req(client, "open")
    req(client, "preview", mode="hf", peer="T2", code=404)
    assert req(client, "profiles")["profiles"] == ["T1"]
    req(client, "open", "T2")
    for topic in ("skywave/general", "personal/notes"):
        req(client, "topic", topic=topic, join=True)
        req(client, "queue", input={"kind":"post", "topic":topic, "body":"Station 1"}, id=uuid.uuid4().hex)
    for call in ("T2", "T3"):
        req(client, "queue", input={"kind":"dm", "to":call, "body":"Please confirm"}, id=uuid.uuid4().hex)
    monkeypatch.delenv("HF_FIREBALL_PYTHON", raising=False)
    before = req(client, "state")["station"]
    first = req(client, "preview", mode="hf", peer="T2", snr_db=20, turnaround_ms=350)
    assert first["counts"]["post"] == first["counts"]["dm"] == 1
    assert first["outgoing"] == 2 and first["topics"] == ["skywave/general"]
    assert first["chunks"] == 1 and first["seconds"] < 1 and first["saved_seconds"] > 0
    assert "Please confirm" not in str(first) and "personal/notes" not in str(first)
    assert req(client, "state")["station"] == before
    assert req(client, "unread", "T2") == {"mail":0,"channels":0}
    assert req(client, "sync", peer="T2", mode="local")["sent"] == first["outgoing"]
    assert req(client, "preview", peer="T2", mode="local")["outgoing"] == 0


def test_station_api_only_takes_mailbox_configuration_from_host(client, monkeypatch):
    req(client, "open")
    monkeypatch.delenv("SKYWAVE_MAILBOX_CONFIG", raising=False)
    assert req(client, "mailbox_peers")["peers"] == []
    req(client, "mailbox_peers", path="mailbox.json", code=422)
    req(client, "mailbox_preview", peer="HUB", code=422)
    req(client, "mailbox_poll", peer="HUB", revision=1, confirmation="T1 -> HUB",
        review="a"*32, address="127.0.0.1", code=422)
    req(client, "mailbox_poll", peer="HUB", revision=1, confirmation="T1 -> HUB",
        review="a"*32, code=409)


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="needs local Fireball build")
def test_network_end_to_end_passband(client, monkeypatch):
    monkeypatch.setenv("HF_FIREBALL_PYTHON", os.environ["SKYWAVE_TEST_MODEM"])
    req(client, "open")
    req(client, "open", "T2")
    req(client, "queue", id=uuid.uuid4().hex, input={"kind": "mail", "to": "T2", "body": "Hello"})
    r = req(client, "sync", mode="hf", peer="T2", turnaround_ms=350)
    assert not r["errors"], r
    assert r["sent"] == r["receipts"] == 1 and r["chunks"] == 2
    assert 1.83 < r["seconds"] < 1.84
    row = req(client, "state")["station"]["messages"][0]
    assert row["status"] == "delivered"
    assert row["arrival"] == {"link":"hf","peer":"T2","at":row["delivered_at"]}
    assert req(client,"state","T2")["station"]["messages"][0]["arrival"]["link"] == "hf"


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="needs local Fireball build")
def test_offline_wideband_exchange_and_benchmark(client, monkeypatch):
    monkeypatch.setenv("HF_FIREBALL_PYTHON", os.environ["SKYWAVE_TEST_MODEM"])
    req(client, "open")
    req(client, "open", "T2")
    blob = os.urandom(12000)
    files = [{"name": "noise.bin", "data": base64.b64encode(blob).decode("ascii")}]
    req(client, "queue", id=uuid.uuid4().hex, input={"kind": "mail", "to": "T2", "body": "Files", "files": files})
    r = req(client, "sync", mode="wideband", peer="T2", profile="2m", snr_db=20)
    assert not r["errors"] and r["receipts"] == r["sent"] == 1 and r["chunks"] == 2, r
    assert 0 < r["seconds"] < 0.1
    assert req(client, "state")["station"]["messages"][0]["arrival"]["link"] == "wideband"
    assert req(client, "state")["station"]["messages"][0]["status"] == "delivered"
    rows = req(client, "speed", snr_db=30, channel="multipath", offset=275)["rows"]
    assert all(r["crc_ok"] and r["verified"] for r in rows)
    assert rows[-1]["net_bps"] > 5e6 and len(rows) == 6
    rows = req(client, "speed", snr_db=0, size=128)["rows"]
    assert all(r["net_bps"] == 0 for r in rows if not r["verified"])


def test_invalid_trials_rejected_before_invocation(client):
    req(client, "open")
    req(client, "open", "T2")
    req(client, "sync", mode="wideband", peer="T2", profile="7g", code=422)
    req(client, "sync", mode="wideband", peer="T2", snr_db=5, code=422)
    req(client, "speed", snr_db=100, code=422)
    req(client, "speed", size=99999999999999999999, code=422)
    req(client, "speed", channel="unknown", code=422)
    req(client, "sync", peer="T2", mode="resume", rounds=5, code=422)
    req(client, "sync", peer="T2", mode="resume", rounds=False, code=422)
    req(client, "progress", peer="T1", code=422)


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="needs local Fireball build")
def test_file_courier_can_finish_over_resumable_hf(client, monkeypatch):
    import random
    monkeypatch.setenv("HF_FIREBALL_PYTHON", os.environ["SKYWAVE_TEST_MODEM"])
    for call in ("T1","T2"):
        req(client, "open", call)
    payload = random.Random(79).randbytes(38 * 1024)
    ident = uuid.uuid4().hex
    encoded = base64.b64encode(payload).decode()
    sent = req(client, "queue", id=ident, input={"kind":"mail", "to":"T2",
               "files":[{"name":"field.bin","data":encoded}]})
    assert req(client, "preview", peer="T2", mode="hf")["oversize_bytes"] == sent["wire_bytes"]
    for sender, recipient in (("T1","T2"), ("T2","T1")):
        raw = req(client, "export", sender, peer=recipient, max_bytes=32768)
        assert not req(client, "import", recipient, peer=sender, data=raw["data"])["errors"]
    prior = req(client, "progress", peer="T2")["outgoing"]
    assert 32000 < prior["bytes"] < 32768 and prior["total"] == sent["wire_bytes"]
    assert prior == req(client,"progress","T2",peer="T1")["incoming"]
    turn = req(client,"sync",peer="T2",mode="resume",rounds=1)
    assert not turn["errors"] and turn["more"] and turn["chunks"] == 2
    assert turn["outgoing"]["bytes"] > prior["bytes"] + 4500
    assert not req(client, "state", "T2")["station"]["messages"]
    finish = req(client,"sync",peer="T2",mode="resume",rounds=2)
    assert not finish["errors"] and not finish["more"], finish
    assert finish["sent"] == finish["receipts"] == 1
    assert finish["chunks"] == 3 and finish["wire_bytes"] < 2500
    assert finish["outgoing"]["files"] == 0
    assert req(client,"state","T2")["station"]["messages"][0]["arrival"]["link"] == "resume"
    assert not req(client, "progress", "T2", peer="T1")["incoming"]["bytes"]
    assert req(client, "state")["station"]["messages"][0]["status"] == "delivered"
    assert client.get(f"/api/network/attachment?station=T2&id={ident}&index=0").content == payload
    assert not req(client,"sync",peer="T2",mode="resume")["chunks"]


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="needs local Fireball build")
def test_maximum_attachment_across_fragmented_wideband(client, monkeypatch):
    import random
    monkeypatch.setenv("HF_FIREBALL_PYTHON", os.environ["SKYWAVE_TEST_MODEM"])
    for call in ("T1", "T2"):
        req(client, "open", call)
    payload = random.Random(2026).randbytes(1 << 20)
    key = uuid.uuid4().hex
    files = [{"name": "field.bin", "data": base64.b64encode(payload).decode("ascii")}]
    req(client, "queue", id=key, input={"kind": "mail", "to": "T2", "body": "Field", "files": files})
    # HF is bounded and never silently copies oversize traffic through another link.
    too_big = req(client, "sync", mode="hf", peer="T2")
    assert too_big["errors"] and too_big["more"] and not too_big["sent"]
    r = req(client, "sync", mode="wideband", peer="T2", profile="2m", snr_db=20)
    assert not r["errors"] and r["receipts"] == r["sent"] == 1
    assert r["chunks"] == r["attempts"] == 18 and r["transport_bytes"] == r["wire_bytes"] + 17 * 19
    assert 1.5 < r["seconds"] < 1.7 and not r["more"]
    assert req(client, "state")["station"]["messages"][0]["status"] == "delivered"
    assert client.get(f"/api/network/attachment?station=T2&id={key}&index=0").content == payload


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="needs local Fireball build")
def test_batch_chat_over_skywave_passband(client, monkeypatch):
    monkeypatch.setenv("HF_FIREBALL_PYTHON", os.environ["SKYWAVE_TEST_MODEM"])
    req(client, "open")
    req(client, "open", "T2")
    for i in range(12):
        req(client, "queue", id=uuid.uuid4().hex, input={"kind": "dm", "to": "T2", "body": f"Report {i}"})
    r = req(client, "sync", mode="hf", peer="T2")
    assert r["sent"] == r["receipts"] == 12 and not r["errors"], r
    assert r["saved_bursts"] == 22 and r["batches"] == r["chunks"] == 2
    assert r["seconds"] < 5 and r["saved_seconds"] > 20
    assert req(client, "unread", "T2")["channels"] == 12
    assert all(m["status"] == "delivered" for m in req(client, "state")["station"]["messages"])
    assert req(client, "sync", mode="hf", peer="T2")["wire_bytes"] == 0


def test_weather_envelope_through_receiver_inbox(client, tmp_path, monkeypatch):
    from backend.providers import hf_rx_store
    from backend.providers.wx_bundle import encode_wx_grid_v2
    monkeypatch.setattr(hf_rx_store, "HF_RX_STORE_PATH", tmp_path / "weather.json")
    req(client, "open")
    req(client, "open", "T2")
    wx = encode_wx_grid_v2({"fetched_at": 1700000000,
        "location": {"lat": 40.1, "lon": -75.1, "grid": "FN20"},
        "current": {"baro_hpa": 1013.2, "wind_kt": 10, "temp_c": 20}}, {})
    key = uuid.uuid4().hex
    req(client, "queue", id=key, input={"kind": "mail", "to":"T2", "body":"Test frame",
        "files":[{"name":"SIMULATED_WX2.wx2", "data":wx["wire_b64"]}]})
    assert req(client, "sync", mode="local", peer="T2")["receipts"] == 1
    blob = client.get("/api/network/attachment",params={"station":"T2","id":key,"index":0}).content
    assert blob == base64.b64decode(wx["wire_b64"])
    frame = {"wire_b64":base64.b64encode(blob).decode()}
    checked = client.post("/api/wx-bundle/decode",json=frame)
    assert checked.json()["crc_ok"] and checked.json()["current"]["baro_hpa"] == 1013.2
    assert not hf_rx_store.HF_RX_STORE_PATH.exists()
    saved = client.post("/api/wx-bundle/ingest",json=dict(frame, from_callsign="T1",
        origin="simulation",mode="Fireball Network",station_name="Fireball · T1"))
    assert saved.status_code == 200, saved.text[:240]
    assert saved.json()["packet"]["origin"] == "simulation"
    assert saved.json()["dashboard"]["hf_rx_meta"]["from_callsign"] == "T1"
    damaged = blob[:-1] + bytes([blob[-1] ^ 1])
    assert client.post("/api/wx-bundle/decode",json={"wire_b64":base64.b64encode(damaged).decode()}).status_code >= 400
