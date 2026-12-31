"""Isolated PWS input and station identity checks. No provider traffic."""
import asyncio

import httpx
import pytest

from backend.providers import pws


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    monkeypatch.setattr(pws, "_LATEST_PWS", None)
    monkeypatch.setattr(pws, "_LAST_POLL_TS", 0.0)
    monkeypatch.setattr(pws, "_LAST_POLL_KEY", None)
    monkeypatch.setattr(pws, "_LOCAL_REVISION", 0)


def poll(cfg, response=None):
    def handler(request):
        if response is None:
            raise httpx.ReadTimeout("offline", request=request)
        return httpx.Response(200, json=response)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await pws.poll_pws({"enabled": True, **cfg}, client)

    return asyncio.run(run())


def test_indoor_only_does_not_supply_surface_temperature_humidity_or_dewpoint():
    reading = pws.ingest_ecowitt_payload({"tempinf": 71, "humidityin": 44})
    assert (reading["indoor_temp_f"], reading["indoor_humidity"]) == (71, 44)
    assert all(reading[k] is None for k in ("temp_f", "temp_c", "humidity", "dewp_c", "dewp_f"))


@pytest.mark.parametrize("temps,expected_f", [
    ({"tempc": "0"}, 32),
    ({"tempf": "bad", "tempc": 0}, 32),
    ({"tempf": "0", "tempc": 19}, 0),
])
def test_outdoor_zero_is_valid_and_indoor_humidity_cannot_supply_dewpoint(temps, expected_f):
    reading = pws.ingest_ecowitt_payload({**temps, "tempinf": 72, "humidityin": 50, "windspeedmph": 0})
    assert reading["temp_f"] == expected_f
    assert reading["humidity"] is reading["dewp_c"] is None
    assert reading["wind_kt"] == 0
    reading = pws.ingest_ecowitt_payload({**temps, "humidity": 0, "humidityin": 50})
    assert reading["humidity"] == 0


def test_ambient_honors_explicit_device_and_allows_default_only_when_unspecified():
    cfg = dict(mode="ambient_cloud", ambient_api_key="test", ambient_app_key="test")
    devices = [
        {"macAddress": "01", "lastData": {"tempf": 41}},
        {"macAddress": "AB", "lastData": {"tempf": 50}},
    ]
    assert poll(cfg, devices)["temp_f"] == 41
    assert poll(dict(cfg, ambient_mac=" ab "), devices)["temp_f"] == 50
    assert poll(dict(cfg, ambient_mac="02"), devices) is None
    assert poll(dict(cfg, ambient_mac="02", ambient_api_key="")) is None
    assert poll({}) is None


def test_wu_rejects_mismatched_station_and_never_reuses_other_target():
    cfg = dict(mode="wu_pws", wu_station_id="station1", wu_api_key="test")
    data = {"observations": [{"stationID": "STATION1", "metric": {"temp": 0}}]}
    assert poll(cfg, data)["temp_c"] == 0
    assert poll(dict(cfg, wu_station_id="station2"), data) is None
    assert poll(dict(cfg, wu_station_id="station2")) is None


def test_custom_fallback_stays_at_same_url_without_renewing_time(monkeypatch):
    cfg = dict(mode="custom_json", custom_url="https://example.invalid/a")
    first = poll(cfg, {"tempc": 0, "tempinf": 72})
    assert first["source"] == "custom_json" and first["temp_c"] == 0
    monkeypatch.setattr(pws, "_LAST_POLL_TS", -1000)
    assert poll(cfg) is first
    assert poll(dict(cfg, custom_url="https://example.invalid/b")) is None
    assert poll(dict(mode="ambient_cloud")) is None
    assert poll({}) is None


def test_simulator_and_push_are_local_only_and_clear_resets_cache():
    sample = pws.ingest_ecowitt_payload({"tempf": 33}, simulated=True)
    assert poll({}) is sample
    assert poll({"mode": "custom_json", "custom_url": "https://example.invalid"}) is None
    assert poll({"enabled": False}) is None
    actual = pws.ingest_ecowitt_payload({"tempf": 62})
    assert poll({}) is actual and actual["source"] == "ecowitt_push"
    pws.clear_latest_pws()
    assert poll({}) is pws.get_latest_pws() is None


@pytest.mark.parametrize("clear", [True, False])
def test_late_poll_cannot_undo_local_change(clear):
    def handler(request):
        if clear:
            pws.clear_latest_pws()
        else:
            pws.ingest_ecowitt_payload({"tempf": 62})
        return httpx.Response(200, json={"tempf": 42})

    async def run():
        cfg = {"enabled": True, "mode": "custom_json", "custom_url": "https://example.invalid"}
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await pws.poll_pws(cfg, client)

    assert asyncio.run(run()) is None
    latest = pws.get_latest_pws()
    if clear:
        assert latest is None
    else:
        assert latest["source"] == "ecowitt_push" and latest["temp_f"] == 62
