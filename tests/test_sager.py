"""Local Sager table parity, six-hour history and isolated point forecasts."""
import asyncio
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from itertools import product

import httpx
import pytest

from backend.providers import sager, weather


def sample(now, offset=-18000):
    local = (now + timedelta(seconds=offset)).replace(tzinfo=None, minute=0, second=0, microsecond=0)
    return {
        "utc_offset_seconds": offset,
        "current": {"time": local.replace(minute=30).isoformat(timespec="minutes"),
                    "cloud_cover": 40, "precipitation": 0, "weather_code": 2},
        "hourly": {
            "time": [(local + timedelta(hours=i)).isoformat(timespec="minutes") for i in range(-6, 2)],
            "pressure_msl": [979, 980, 980, 990, 988, 981, 980, 1025],
            "wind_direction_10m": [335] * 6 + [315, 90],
            "wind_speed_10m": [12] * 8,
            "precipitation_probability": [100] * 8,
        },
    }


def test_all_5000_combinations_and_source_examples():
    pairs = [*product("N NE E SE S SW W NW".split(), ["BACKING", "STEADY", "VEERING"]), ("calm", "STEADY")]
    assert len(sager._table()["SAGER_TABLE"]) == 5000
    for pair, band, trend, sky in product(pairs, range(1, 9), range(1, 6), range(1, 6)):
        result = sager.lookup(*pair, band, trend, sky)
        assert all(result.values())
    assert sager.lookup("NW", "STEADY", 7, 2, 2) == {
        "outlook": "Fair and cooler.", "wind": "Northwest or North", "speed": "Gale (39-54 mph)"}
    assert sager.lookup("N", "BACKING", 1, 1, 1)["speed"].startswith("No important change.")
    assert sager.lookup("calm", "STEADY", 8, 5, 5)["wind"] == "Shifting (or variable) early, changing to West or Northwest"


def test_local_history_crosses_midnight_and_ignores_future_and_three_hour_change():
    now = datetime(2027, 1, 2, 6, 45, tzinfo=timezone.utc)
    data = sample(now)
    result = sager.forecast(data, 40, now=now)
    assert result == {**sager.lookup("NW", "STEADY", 7, 2, 2), "as_of": "2027-01-02T06:00:00+00:00"}
    assert sager.forecast(data, 25, now=now) is None
    assert sager.forecast(data, -34, now=now) is None
    assert sager.forecast(data, 40, now=now + timedelta(hours=2)) is None
    assert sager.forecast(data, 40, now=now - timedelta(hours=2)) is None
    data["hourly"]["time"][0] = "2027-01-01T18:00"
    assert sager.forecast(data, 40, now=now) is None
    data = sample(now)
    data["hourly"]["pressure_msl"][0] = None
    assert sager.forecast(data, 40, now=now) is None


def test_wind_wrap_calm_pressure_and_sky_bands():
    assert sager._wind(10, 30, 4, 345) == ("NE", "VEERING")
    assert sager._wind(10, 345, 4, 30) == ("N", "BACKING")
    assert sager._wind(10, 359, 4, 1) == ("N", "STEADY")
    assert sager._wind(0, None, 0, None) == ("calm", "STEADY")
    assert sager._wind(10, 120, 4, None) is None
    assert sager._wind(10, None, 4, 120) is None
    assert [sager.pressure_band(x) for x in [1032, 1021, 1015, 1010, 1002, 996, 981, 969]] == list(range(1, 9))
    assert [sager.pressure_trend(x) for x in [2, 1, 0, -1, -2]] == list(range(1, 6))
    assert [sager.sky_code({"cloud_cover": x}) for x in [0, 40, 70, 98]] == [1, 2, 3, 4]
    assert sager.sky_code({"cloud_cover": 20, "precipitation": 0.1}) == 5
    assert sager.sky_code({"cloud_cover": 20, "weather_code": 61}) == 5
    assert sager.sky_code({}) is None


def test_reuses_station_download_and_caches_points_by_coordinates_and_model(monkeypatch):
    monkeypatch.setattr(weather, "_CACHE", OrderedDict())
    calls = []

    def reply(req):
        if req.url.path != "/v1/forecast":
            return httpx.Response(503)
        calls.append(req.url.params)
        return httpx.Response(200, json=sample(datetime.now(timezone.utc)))

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            station = await weather.get_station_weather(
                dict(lat=40, lon=-77, icao="KUNV", country_code="US"), client=client)
            assert station["sager"]["outlook"] == "Fair and cooler."
            same = await weather.get_point_sager(40, -77, "best_match", client)
            assert same["forecast"] == station["sager"]
            assert len(calls) == 1
            for _ in range(2):
                point = await weather.get_point_sager(42, -78, "best_match", client)
                assert point["health"]["state"] == "fresh"
            assert len(calls) == 2
            assert calls[-1]["past_hours"] == "6" and calls[-1]["forecast_hours"] == "1"
            await weather.get_point_sager(42, -78, "gfs_seamless", client)
            assert calls[-1]["models"] == "gfs_seamless"
            await weather.get_point_sager(42, -79, "gfs_seamless", client)
            assert len(calls) == 4
            assert (await weather.get_point_sager(23, -77, "best_match", client))["forecast"] is None
            assert len(calls) == 4

    asyncio.run(check())


@pytest.mark.parametrize("code", [200, 429, 503])
def test_point_failures_do_not_borrow_station_readings(monkeypatch, code):
    monkeypatch.setattr(weather, "_CACHE", OrderedDict())
    weather._cache_set("om:40.000:-77.000:best_match", sample(datetime.now(timezone.utc)))

    async def check():
        transport = httpx.MockTransport(lambda _: httpx.Response(code, json={}))
        async with httpx.AsyncClient(transport=transport) as client:
            result = await weather.get_point_sager(46, -80, "best_match", client)
            assert result["forecast"] is None and result["health"]["state"] == "unavailable"
    asyncio.run(check())


def test_point_route_validates_parameters_and_does_not_change_qth(monkeypatch):
    from backend import main
    monkeypatch.setattr(weather, "_CACHE", OrderedDict())
    monkeypatch.setattr(main, "save_config", lambda *_: pytest.fail("Map probe wrote station settings"))
    requests = []

    def reply(req):
        requests.append(req)
        return httpx.Response(200, json=sample(datetime.now(timezone.utc), offset=0))

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as upstream, \
                httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as client:
            monkeypatch.setattr(main.app.state, "http_client", upstream, raising=False)
            for query in ("lat=95&lon=1", "lat=40&lon=-190", "lat=40&lon=-80&model=nope"):
                assert (await client.get("/api/weather/sager?" + query)).status_code == 422
            unsupported = await client.get("/api/weather/sager?lat=22&lon=0")
            assert unsupported.json()["health"]["state"] == "unsupported"
            assert not requests
            result = await client.get("/api/weather/sager?lat=45&lon=-80&model=ecmwf_ifs025")
            assert len(requests) == 1
            assert requests[0].url.params["models"] == "ecmwf_ifs025"
            assert result.headers["cache-control"] == "no-store"
            assert result.json()["forecast"]["wind"] == "Northwest or North"

    asyncio.run(check())
