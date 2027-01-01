"""Map and station parity and point-specific alert caching, with no live services."""
import asyncio

import httpx
import pytest

from backend.providers import synoptic, weather


@pytest.fixture(autouse=True)
def isolated_caches(monkeypatch):
    for module in (synoptic, weather):
        monkeypatch.setattr(module, "_CACHE", type(module._CACHE)())


@pytest.mark.parametrize("fields, category, speed, direction, card", [
    ({"visib": "0.5", "clouds": [{"cover": "OVC", "base": 300}]}, "LIFR", None, None, "—"),
    ({"clouds": [{"cover": "CLR"}]}, "UNK", None, None, "—"),
    ({"visib": "10+"}, "UNK", None, None, "—"),
    ({"visib": "10+", "clouds": [{"cover": "CLR"}], "wspd": 0}, "VFR", 0, None, "CALM"),
    ({"visib": 0, "clouds": [{"cover": "BKN", "base": 0}], "wdir": 0, "wspd": 5}, "LIFR", 5, 0, "N"),
    ({"fltCat": "IFR", "wspd": 6, "wdir": "VRB"}, "IFR", 6, None, "VRB"),
    ({"fltCat": "MVFR", "wspd": "12", "wdir": "090"}, "MVFR", 12, 90, "E"),
    ({"fltCat": "VFR", "wspd": 9}, "VFR", 9, None, "—"),
    ({"fltCat": "?", "wspd": "nan", "wdir": "inf"}, "UNK", None, None, "—"),
    ({"visib": "10+", "clouds": [{"cover": "OVC", "base": "?"}],
      "wspd": -1, "wdir": 361}, "UNK", None, None, "—"),
])
def test_same_metar_on_map_and_station(fields, category, speed, direction, card):
    row = {"icaoId": "TEST", "lat": 40.0, "lon": -70.0, "temp": 0, **fields}

    def handler(req):
        return httpx.Response(200, json=[row] if req.url.path.endswith("/metar") else [])

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            station = await weather.fetch_metar_taf("TEST", 40, -70, client)
            pin, = await synoptic.fetch_bbox_metars(39, -71, 41, -69, client)
            assert pin["flt_cat"] == station["flight_cat"] == category
            assert pin["wind_kt"] == station["wind_kt"] == speed
            assert pin["wind_dir"] == station["wind_dir_deg"] == direction
            assert pin["wind_dir_card"] == station["wind_dir_card"] == card

    asyncio.run(check())


def test_alert_cache_and_health_use_the_provider_point():
    points = []

    def handler(req):
        if not req.url.path.endswith("/alerts/active"):
            return httpx.Response(503)
        point = req.url.params["point"]
        points.append(point)
        if point == "40.0010,-70.0000":
            return httpx.Response(200, json={"features": []})
        if point == "40.0040,-70.0000":
            return httpx.Response(200, json={"features": [{"properties": {"event": "Fixture"}}]})
        return httpx.Response(503)

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            async def station(lat, lon=-70):
                location = {"name": "Fixture", "lat": lat, "lon": lon, "icao": "TEST", "country_code": "US"}
                return await weather.get_station_weather(location, client=client)

            clear = await station(40.001)
            alerted = await station(40.004)
            repeat = await station(40.00401)
            unavailable = await station(40.004, -70.001)
            assert clear["alerts"] == [] and clear["health"]["alerts"]["state"] == "fresh"
            assert [item["event"] for item in alerted["alerts"]] == ["Fixture"]
            assert repeat["alerts"] == alerted["alerts"] and repeat["health"]["alerts"]["state"] == "fresh"
            assert unavailable["alerts"] == [] and unavailable["health"]["alerts"]["state"] == "unavailable"
            assert points == ["40.0010,-70.0000", "40.0040,-70.0000", "40.0040,-70.0010"]

    asyncio.run(check())
