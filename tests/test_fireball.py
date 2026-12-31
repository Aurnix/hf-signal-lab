import asyncio
import base64
import json
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from backend.main import app
from backend.providers import fireball as fb
from backend.providers.wx_bundle import encode_wx_grid_v2


def client(host="127.0.0.1", origin="http://127.0.0.1:18766"):
    return TestClient(app, base_url="http://127.0.0.1:18766", client=(host, 41000),
                      headers={"Origin": origin, "X-Signal-Lab": "fireball"})


def status(**updates):
    return json.dumps(dict(dict(callsign="N0TEST", state="CONNECTED", peer="K0ABC", tx_mcs=5,
        rx_mcs=4, snr_2500_db=8.1, max_bw_hz=2400, use_l4=True, ptt=False,
        tx_buffer_bytes=0, tx_app_bytes=190, tx_wire_bytes=196, rx_app_bytes=154,
        air_s=10.41, extra="do not forward"), **updates))


def test_only_status_after_greeting(monkeypatch):
    sent = []
    class Writer:
        def write(self, raw):
            sent.append(raw)
        async def drain(self):
            pass
        def close(self):
            sent.append("closed")

    async def connect(host, port, limit):
        assert (host, port, limit) == ("127.0.0.1", 8300, 4096)
        r = asyncio.StreamReader()
        r.feed_data(b"OK FIREBALL v0.2 N0TEST\r\nPTT OFF\r\nSTATE CONNECTED K0ABC\r\n")
        r.feed_data(b"STATUS " + status().encode() + b"\r\n")
        r.feed_eof()
        return r, Writer()
    monkeypatch.setattr(fb.asyncio, "open_connection", connect)
    reply = client().post("/api/fireball/status")
    assert reply.status_code == 200
    assert reply.json()["tx_mcs"] == 5 and "extra" not in reply.json()
    assert sent == [b"STATUS\r\n", "closed"]


def test_other_service_is_never_written_to(monkeypatch):
    class Writer:
        def close(self):
            pass
    async def connect(*args, **kwargs):
        r = asyncio.StreamReader()
        r.feed_data(b"OK OTHER v0.2 N0TEST\r\n")
        return r, Writer()
    monkeypatch.setattr(fb.asyncio, "open_connection", connect)
    assert client().post("/api/fireball/status").status_code == 502


def test_idle_and_unusable_status():
    idle = fb.clean_status(status(peer="", state="IDLE"), "N0TEST")
    assert idle["tx_mcs"] is None and idle["snr_2500_db"] is None
    for bad in (status(tx_app_bytes=-1), status(air_s=float("nan")), status(ptt="false"),
                status(tx_mcs=42), status(callsign="N0OTHER")):
        with pytest.raises(ValueError):
            fb.clean_status(bad, "N0TEST")


def test_local_only(monkeypatch):
    monkeypatch.delenv("HF_FIREBALL_PYTHON", raising=False)
    for remote in (client(host="192.0.2.7"), client(origin="https://example.org")):
        assert remote.post("/api/fireball/status").status_code == 403
        assert remote.post("/api/fireball/loopback", json={"wire_b64": "A"*32}).status_code == 403
    assert client().post("/api/fireball/loopback", json={"wire_b64": "A"*32}).status_code == 503


PASS = """Loopback PASS | AWGN SNR=+10.0 dB (CFO=+0.0 Hz, SFO=+0 ppm)
  Payload: 190 B app -> 196 B wire (0.97x L4) | MCS path: [5] | Bursts TX=1 (ctrl=2)
  Simulated on-air session time (incl. connect/ACK/disc/turnaround): 10.41 s
  Whole-session net: 150.6 bps RAW | 146.0 bps EFFECTIVE (L4)"""


def test_loopback_requires_verified_output():
    assert fb.parse_pass(PASS, 190, 10)["effective_bps"] == 146.0
    for text in (PASS.replace("PASS","FAIL"), PASS.replace("190 B", "191 B"),
                 PASS.replace("+10", "+15"), PASS.replace("10.41", "0"), PASS[:40]):
        with pytest.raises(ValueError):
            fb.parse_pass(text, 190, 10)


def test_packet_validation_and_offline_invocation(monkeypatch):
    import sys
    from types import SimpleNamespace
    monkeypatch.setenv("HF_FIREBALL_PYTHON", sys.executable)
    payload = encode_wx_grid_v2({}, {})["wire_b64"]
    raw = base64.b64decode(payload)
    files = []
    def runner(args, **opts):
        assert args[1:6] == ["-I", "-B", "-m", "hf_ai_modem.cli", "loopback"]
        assert opts["timeout"] == 150
        assert args[args.index("--burst") + 1] == "3"
        files.append(Path(args[-1]))
        assert files[-1].read_bytes() == raw
        return SimpleNamespace(returncode=0, stdout=PASS.replace("190 B", f"{len(raw)} B").encode())
    monkeypatch.setattr(fb.subprocess, "run", runner)
    api = client()
    endpoint = "/api/fireball/loopback"
    for bad in [raw[:-1], raw + b"x", raw[:-1] + bytes([raw[-1] ^ 1])]:
        assert api.post(endpoint, json={"wire_b64": base64.b64encode(bad).decode()}).status_code == 422
    assert api.post(endpoint, json={"wire_b64":payload, "snr_db":30}).status_code == 422
    assert api.post(endpoint, json={"wire_b64":payload, "burst": 6}).status_code == 422
    assert not files
    assert api.post(endpoint, json={"wire_b64":payload, "burst":3}).json()["burst"] == 3
    assert len(files) == 1 and not files[0].exists()
