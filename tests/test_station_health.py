"""Read-only station diagnostics. Uses local fixtures without provider calls."""
import asyncio
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi.testclient import TestClient

from backend import main
from backend.providers import pws, weather


@pytest.fixture(autouse=True)
def isolated():
    pws.clear_latest_pws()
    yield
    pws.clear_latest_pws()


def test_session_tracks_receipts_excludes_replays_and_distinguishes_gaps():
    reading = pws.ingest_ecowitt_payload({"tempc": 0, "battout": "0"})
    cfg = {"enabled": True}
    # Re-reading a cached packet must not create another arrival.
    assert asyncio.run(pws.poll_pws(cfg)) is reading
    at = datetime.fromisoformat(reading["received_at"])
    result = pws.station_health(cfg, now=at + timedelta(minutes=3))
    assert result["arrivals"] == [None] * 56 + [1, 0, 0, 0]
    assert result["reading"]["battery"] == {"battout": 0}
    assert pws.station_health(cfg, now=at + timedelta(hours=3))["arrivals"] == [0] * 60
    pws.clear_latest_pws()
    assert pws.station_health(cfg)["arrivals"] == [None] * 60


def test_health_is_home_only_and_forgets_simulation(monkeypatch):
    cfg = {"enabled": True, "ambient_api_key": "do-not-return"}
    monkeypatch.setattr(main, "load_config", lambda: {"pws": cfg})
    client = TestClient(main.app)
    pws.ingest_ecowitt_payload({"tempc": 12}, simulated=True)
    assert client.get("/api/pws/health").json()["reading"]["source"] == "simulation"
    pws.ingest_ecowitt_payload({"tempc": 0, "PASSKEY": "do-not-return",
                                "battery_pct": 98, "battery_v": -4, "wh65batt": "1"})
    res = client.get("/api/pws/health")
    assert "do-not-return" not in res.text
    assert res.json()["reading"]["battery"] == {"battery_pct": 98, "wh65batt": 1}
    assert res.json()["reading"]["source"] == "ecowitt_push"
    assert sum(x or 0 for x in res.json()["arrivals"]) == 1
    cfg.update(mode="ambient_cloud")
    assert client.get("/api/pws/health").json()["reading"] is None


def test_poll_cache_and_device_switch():
    cfg = {"enabled": True, "mode": "custom_json", "custom_url": "https://example.invalid/one"}
    async def run():
        transport = httpx.MockTransport(lambda req: httpx.Response(200, json={"humidity": 53}))
        async with httpx.AsyncClient(transport=transport) as client:
            await pws.poll_pws(cfg, client)
            await pws.poll_pws(cfg, client)
            assert sum(v or 0 for v in pws.station_health(cfg)["arrivals"]) == 1
            cfg.update(custom_url="https://example.invalid/two")
            assert pws.station_health(cfg)["reading"] is None
            await pws.poll_pws(cfg, client)
            assert sum(v or 0 for v in pws.station_health(cfg)["arrivals"]) == 1
    asyncio.run(run())


@pytest.mark.parametrize("fields", [
    {"dateutc": "2024-01-01 00:00:00"}, {"dateutc": 1704067200000},
    {"obsTimeUtc": "2024-01-01T00:00:00+00:00"}, {"epoch": 1704067200},
])
def test_source_clock(fields):
    assert pws._observed_at(fields) == "2024-01-01T00:00:00+00:00"
    assert pws._observed_at({"dateutc": "now"}) is None


def test_recent_retrieval_cannot_renew_a_stale_observation():
    old = datetime.now(timezone.utc) - timedelta(minutes=11)
    reading = pws.ingest_ecowitt_payload({"tempc": 99, "dateutc": old.isoformat()})
    async def run():
        transport = httpx.MockTransport(lambda req: httpx.Response(503))
        async with httpx.AsyncClient(transport=transport) as client:
            return await weather.get_station_weather({"lat": 34, "lon": -118}, client=client, pws_reading=reading)
    result = asyncio.run(run())
    assert result["pws"] is None
    assert result["health"]["pws"]["state"] == "stale"
    assert result["current"]["temp_c"] != 99
