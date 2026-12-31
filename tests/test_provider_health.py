"""Offline reliability and provenance checks using only local fixtures."""
import asyncio
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from backend.providers import weather, space_weather as sw, hf_rx_store as rx
from backend.providers.wx_bundle import build_wx_bundle, decode_wx_grid_v2, generate_wx_bulletins

LOC = dict(name="Fixture", grid="FN10bt", lat=40.79, lon=-77.86, icao="KUNV", country_code="US")


@pytest.fixture(autouse=True)
def isolated_caches(monkeypatch, tmp_path):
    monkeypatch.setattr(rx, "HF_RX_STORE_PATH", tmp_path / "packets.json")
    for mod in (weather, sw):
        monkeypatch.setattr(mod, "_CACHE", type(mod._CACHE)())


def query(handler, loc=LOC, **kwargs):
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
            return await asyncio.gather(weather.get_station_weather(loc, client=c, **kwargs),
                                        sw.get_space_weather(client=c))
    return asyncio.run(run())


def outage(req):
    raise httpx.ReadTimeout("fixture timeout", request=req)


def valid(req):
    path = req.url.path
    data = {
        "/alerts/active": {"features": []},
        "/v1/forecast": {"current": {"temperature_2m": 0, "weather_code": 0, "wind_speed_10m": 0}},
        "/products/summary/10cm-flux.json": [{"flux": 120}],
        "/products/noaa-planetary-k-index.json": [{"Kp": 0, "a_running": 0}],
        "/json/goes/primary/xrays-6-hour.json": [{"flux": 2e-6, "energy": "0.1-0.8nm"}],
    }
    return httpx.Response(200, json=data[path]) if path in data else httpx.Response(503)


@pytest.mark.parametrize("handler", [outage, lambda r: httpx.Response(429),
                                      lambda r: httpx.Response(200, json={})])
def test_no_feeds_no_invented_observations(handler):
    w, s = query(handler)
    cur = w["current"]
    assert cur["condition"] == "Unknown" and cur["flight_cat"] == "UNK"
    assert cur["wind_kt"] is cur["precip_prob"] is cur["cloud_cover"] is None
    assert w["health"]["alerts"]["state"] == w["health"]["surface"]["state"] == "unavailable"
    assert w["fetched_at"] is s["fetched_at"] is None
    assert s["sfi"] is s["kp"] is s["xray_flux"] is s["sunspots"] is None
    assert not s["propagation"]["bands"] and not s["muf_24h"]
    assert generate_wx_bulletins(w, s) == []
    assert build_wx_bundle(w, s, None)["v2_binary"] is None
    # Independently exercise the missing-value sentinels of imported frames.
    from backend.providers.wx_bundle import encode_wx_grid_v2
    wire = encode_wx_grid_v2(w, s, None)["wire_b64"]
    decoded = decode_wx_grid_v2(wire)
    assert decoded["current"]["wind_kt"] is None
    assert decoded["space_weather"]["kp"] is None
    restored = rx.build_dashboard_from_rx_packet(rx.ingest_wx_packet(wire)["packet"])
    assert restored["space_weather"]["kp"] is None
    assert not restored["space_weather"]["propagation"]["bands"]
    assert restored["weather"]["current"]["wind_kt"] is None


def test_real_zeros_empty_alerts_and_partial_success():
    w, s = query(valid)
    assert w["current"]["wind_kt"] == w["current"]["temp_c"] == 0
    assert w["current"]["condition"] == "Clear Sky"
    assert w["current"]["flight_cat"] == "UNK"
    assert w["health"]["alerts"]["state"] == "fresh" and not w["alerts"]
    assert w["health"]["surface"]["state"] == "fresh"
    assert s["kp"] == s["a_index"] == 0 and s["sunspots"] is None
    assert s["propagation"]["bands"] and len(s["muf_24h"]) == 24
    assert all("None" not in item["body"] for item in generate_wx_bulletins(w, s))


def test_old_successes_keep_their_age_when_refresh_fails(monkeypatch):
    w, s = query(valid)
    for mod in (weather, sw):
        for key, value in list(mod._CACHE.items()):
            mod._CACHE[key] = (value[0] - 2000, *value[1:])
    def partial(req):
        if "10cm-flux" in req.url.path:
            return httpx.Response(200, json={"Flux": 151})
        return httpx.Response(503)
    stale, solar = query(partial)
    assert stale["health"]["alerts"]["state"] == stale["health"]["surface"]["state"] == "stale"
    assert stale["fetched_at"] == w["fetched_at"]
    assert solar["sfi"] == 151 and solar["kp"] == 0
    assert solar["health"]["kp"]["received_at"] == s["health"]["kp"]["received_at"]
    assert solar["health"]["kp"]["state"] == "stale"
    assert not solar["propagation"]["bands"]
    assert not generate_wx_bulletins(stale, solar)
    recovered, fresh = query(valid)
    assert recovered["health"]["alerts"]["state"] == "fresh"
    assert fresh["health"]["kp"]["state"] == "fresh"
    assert fresh["propagation"]["bands"]


def test_bad_payload_does_not_replace_good_data_or_cross_locations():
    query(valid)
    for key, value in list(weather._CACHE.items()):
        weather._CACHE[key] = (value[0] - 2000, *value[1:])
    def malformed(req):
        return httpx.Response(200, json={"features": [{}], "current": {"temperature_2m": "oops"}})
    w, _ = query(malformed)
    assert w["current"]["temp_c"] == 0 and w["health"]["surface"]["state"] == "stale"
    other, _ = query(outage, dict(LOC, lat=30, lon=20, icao="TEST", country_code="XX"))
    assert other["current"]["temp_c"] is None
    assert other["health"]["alerts"]["state"] == "unsupported"


def test_old_metar_and_stale_pws_do_not_override_a_current_model():
    old = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    def handler(req):
        if req.url.path.endswith("/metar"):
            return httpx.Response(200, json=[{"temp": 35, "reportTime": old}])
        return valid(req)
    w, _ = query(handler, pws_reading={"temp_c": 44, "received_at": old})
    assert w["current"]["temp_c"] == 0
    assert w["health"]["pws"]["state"] == w["health"]["aviation"]["state"] == "stale"


def test_simulated_pws_provenance_replaced_on_real_ingest(monkeypatch):
    from backend import main
    from backend.providers import pws
    from fastapi.testclient import TestClient

    monkeypatch.setattr(pws, "_LATEST_PWS", None)
    monkeypatch.setattr(main, "load_config", lambda: {"pws": {}})
    monkeypatch.setattr(main, "save_config", lambda cfg: None)
    response = TestClient(main.app).post("/api/pws/simulate", json={})
    assert response.status_code == 200
    reading = asyncio.run(pws.poll_pws({"enabled": True}))
    assert response.json()["reading"]["source"] == reading["source"] == "simulation"
    w, swx = query(valid, pws_reading=reading)
    assert w["current"]["sources"]["wind"].startswith("PWS:")
    assert w["pws"]["source"] == "simulation"
    assert w["health"]["pws"]["origin"] == "Simulated PWS"
    monkeypatch.setattr(main, "get_offline_readiness", lambda: {})
    packet = TestClient(main.app).post("/api/wx-bundle/ingest", json={
        "wire_b64": build_wx_bundle(w, swx)["v2_binary"]["wire_b64"],
        "origin": "simulation", "mode": "PWS SIM",
    })
    assert packet.status_code == 200
    assert packet.json()["dashboard"]["hf_rx_meta"]["origin"] == "simulation"
    assert rx.list_rx_packets()[0]["mode"] == "PWS SIM"
    pws.ingest_ecowitt_payload({"tempf": 50})
    assert asyncio.run(pws.poll_pws({"enabled": True}))["source"] == "ecowitt_push"


def test_only_xray_preserves_independent_warning():
    def flare(req):
        if "xrays" in req.url.path:
            return httpx.Response(200, json=[{"flux": 2.5e-5, "energy": "0.1-0.8nm"}])
        return httpx.Response(503)
    _, s = query(flare)
    assert s["kp"] is None and s["xray_class"] == "M2.5"
    assert any(a["code"] == "XRAY_FLARE_M" for a in s["storm_alerts"])
    assert not s["propagation"]["bands"]


def test_partial_packet_does_not_extend_current_values_or_interpolate_across_gaps():
    hourly, grid = rx._reconstruct_hourly_and_grid48(
        {"temp_c": 8, "baro_hpa": 1014, "dewp_c": 5, "rh": 76},
        [{"label": "+06h", "wind_kt": 0}, {"label": "+12h", "temp_c": 4, "precip_prob": 0}],
        datetime.now(timezone.utc),
    )
    assert hourly[0]["temp_c"] == 8 and hourly[-1]["temp_c"] == 4
    assert all(h["temp_c"] is None for h in hourly[1:-1])
    assert hourly[6]["wind_kt"] == 0 and hourly[5]["wind_kt"] is None
    assert grid[0]["precip_prob"] is None and hourly[-1]["precip_prob"] == 0
    assert all(hourly[6][k] is None for k in ("pressure_hpa", "dewp_c", "humidity", "precip_mm"))


def test_expired_inputs_stay_visible_but_do_not_get_rebroadcast():
    stale = {"state": "stale"}
    wx = {"location": LOC, "current": {"wind_kt": 0}, "alerts": [{"event": "Old"}],
          "grid_48h": [{"label": "+06h"}], "health": {"forecast": stale, "alerts": stale}}
    solar = {"kp": 5, "sfi": 102, "health": {"kp": stale}}
    bundle = build_wx_bundle(wx, solar)["bundle"]
    assert bundle["swx"]["kp"] is None and bundle["swx"]["sfi"] == 102
    assert bundle["f48"] == [] and bundle["alrt"] == [] and bundle["cur"]["wkt"] == 0
    assert solar["kp"] == 5 and wx["alerts"] and wx["grid_48h"]


def test_stale_wave_fallback_cannot_renew_rating_or_wire_block(monkeypatch):
    from backend.providers import marine
    monkeypatch.setattr(marine, "_OM_CACHE", type(marine._OM_CACHE)())
    monkeypatch.setattr(marine, "_NDBC_CACHE", None)
    monkeypatch.setattr(marine, "_TIDE_CACHE", type(marine._TIDE_CACHE)())

    async def retrieve(handler):
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await marine.get_marine_conditions(0, 0, wind_kt=5, alerts=[], client=client)

    first = asyncio.run(retrieve(lambda req: httpx.Response(200, json={"current": {"wave_height": 0.4}})
                                 if req.url.path.endswith("/marine") else httpx.Response(503)))
    assert first["safety"]["rating"] == "GO"
    cache = marine._OM_CACHE
    key = next(iter(cache))
    cache[key] = (cache[key][0] - 1000, cache[key][1])
    stale = asyncio.run(retrieve(outage))
    assert stale["wave_health"]["state"] == "stale"
    assert stale["current"]["wave_m"] == 0.4
    assert stale["safety"]["rating"] == "INSUFFICIENT DATA"
    w, swx = query(valid)
    wire = build_wx_bundle(w, swx, marine=stale)["v2_binary"]["wire_b64"]
    assert not (decode_wx_grid_v2(wire).get("marine") or {}).get("available")


def test_local_preview_save_and_changed_model_run(monkeypatch):
    from fastapi.testclient import TestClient
    from backend import main
    w, swx = query(valid)
    packet = build_wx_bundle(w, swx)["v2_binary"]

    async def build(**kwargs):
        return {"v2_binary": packet, "fhr": kwargs["fhr"]}

    monkeypatch.setattr(main, "fulfill_grib_request", build)
    monkeypatch.setattr(main, "get_offline_readiness", lambda: {})
    client = TestClient(main.app)
    url = "/api/winlink/grib-request"
    body = dict(lat_min=39, lat_max=42, lon_min=-80, lon_max=-75, fhr=24, ingest=False)
    preview = client.post(url, json=body).json()
    assert preview["fhr"] == 24 and not rx.list_rx_packets()
    body.update(ingest=True, expected_wire_b64="changed")
    assert client.post(url, json=body).status_code == 409
    assert not rx.list_rx_packets()
    body["expected_wire_b64"] = preview["v2_binary"]["wire_b64"]
    saved = client.post(url, json=body).json()["packet"]
    assert saved["origin"] == "local_gfs" and saved["freq_hz"] is saved["snr_db"] is None
    assert saved["wire_b64"] == body["expected_wire_b64"]
    assert client.post(url, json=body).json()["packet"]["id"] == saved["id"]
    assert len(rx.list_rx_packets()) == 1


def test_dashboard_outage_keeps_requested_location_with_unrelated_packet(monkeypatch):
    from fastapi.testclient import TestClient
    from backend import main
    w, swx = query(valid)
    packet = rx.ingest_wx_packet(build_wx_bundle(w, swx)["v2_binary"]["wire_b64"])["packet"]
    requested = dict(LOC, id="requested", lat=36.6, lon=-121.9, grid="CM96bo", icao="KMRY")
    monkeypatch.setattr(main, "load_config", lambda: {"locations": [requested]})
    monkeypatch.setattr(main, "get_offline_readiness", lambda: {})
    monkeypatch.setattr(main, "_create_http_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(outage)))

    async def no_marine(**kwargs):
        return {"available": False}

    monkeypatch.setattr(main, "get_marine_conditions", no_marine)
    client = TestClient(main.app)
    d = client.get("/api/dashboard?location_id=requested&include_synoptic=false").json()
    assert d["location"]["id"] == "requested" and d["hf_rx_meta"] is None
    assert d["weather"]["health"]["surface"]["state"] == "unavailable"
    assert d["hf_rx_packets"][0]["id"] == packet["id"]
    pinned = client.get("/api/dashboard", params={"hf_rx_id": packet["id"]}).json()
    assert pinned["hf_rx_meta"]["packet_id"] == packet["id"]


def test_recent_retrieval_of_old_swpc_observation_does_not_enable_propagation():
    old = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    def handler(req):
        if req.url.path.endswith("/xrays-6-hour.json"):
            return httpx.Response(200, json=[{"time_tag": old, "flux": 2e-6}])
        return valid(req)
    _, solar = query(handler)
    assert solar["health"]["xray"]["observed_at"] == old
    assert solar["health"]["xray"]["state"] == "stale"
    assert solar["health"]["kp"]["state"] == "fresh"
    assert not solar["propagation"]["bands"]


def test_metar_wind_without_bearing_does_not_borrow_model_direction_or_claim_calm():
    def handler(req):
        if req.url.path.endswith("/metar"):
            return httpx.Response(200, json=[{"wspd": 12}])
        if req.url.path.endswith("/forecast"):
            return httpx.Response(200, json={"current": {"wind_direction_10m": 180, "wind_speed_10m": 10}})
        return valid(req)
    w, _ = query(handler)
    assert w["current"]["wind_kt"] == 12 and w["current"]["wind_dir_deg"] is None
    assert w["current"]["wind_dir_card"] == "—" and not w["current"]["baro_trend_arrow"]


@pytest.mark.parametrize("sensor", ["temp_c", "dewp_c", "humidity", "wind_kt", "baro_hpa"])
def test_pws_never_borrows_apparent_temperature_for_mixed_conditions(sensor):
    def model(req):
        if req.url.path.endswith("/forecast"):
            return httpx.Response(200, json={"current": {
                "temperature_2m": 12, "apparent_temperature": 10, "weather_code": 0,
                "wind_speed_10m": 12, "relative_humidity_2m": 80,
            }})
        return valid(req)

    station = {"received_at": datetime.now(timezone.utc).isoformat(),
               "station_name": "Deck", sensor: 1000 if sensor == "baro_hpa" else 0}
    weather_data, _ = query(model, pws_reading=station)
    cur = weather_data["current"]
    assert cur[sensor] == station[sensor]
    assert "PWS:Deck" in cur["sources"].values()
    if sensor == "baro_hpa":
        assert cur["feels_c"] == 10 and cur["sources"]["feels"] == "MODEL"
    else:
        assert cur["feels_c"] is cur["feels_f"] is None
        assert not cur["sources"]["feels"]
    unfused, _ = query(model, pws_reading=station, prefer_pws=False)
    assert unfused["current"]["feels_c"] == 10 and unfused["current"]["feels_f"] == 50


def test_pws_not_polled_for_other_saved_station(monkeypatch):
    from fastapi.testclient import TestClient
    from backend import main
    home, other = dict(LOC, id="home"), dict(LOC, id="other", lat=37, lon=-122)
    monkeypatch.setattr(main, "load_config", lambda: {
        "locations": [home, other], "active_location_id": "home", "pws": {"enabled": True},
    })
    monkeypatch.setattr(main, "get_offline_readiness", lambda: {})
    monkeypatch.setattr(main, "_create_http_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(valid)))

    async def station(*args, **kwargs):
        return {"received_at": datetime.now(timezone.utc).isoformat(), "temp_c": 17}

    async def no_marine(**kwargs):
        return {"available": False}

    monkeypatch.setattr(main, "poll_pws", station)
    monkeypatch.setattr(main, "get_marine_conditions", no_marine)
    client = TestClient(main.app)
    def surface(loc):
        return client.get("/api/dashboard", params={"location_id": loc, "include_synoptic": False}).json()["weather"]
    assert surface("home")["current"]["temp_c"] == 17
    remote = surface("other")
    assert remote["pws"] is None and remote["current"]["temp_c"] == 0
