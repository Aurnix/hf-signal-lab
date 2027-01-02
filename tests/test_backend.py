"""Unit & API smoke tests for HF-AI Signal Lab backend."""
from __future__ import annotations

from fastapi.testclient import TestClient

from backend.main import app
from backend.providers.maidenhead import (
    grayline_terminator,
    haversine_km,
    latlon_to_maidenhead,
    maidenhead_to_latlon,
)
from backend.providers.pws import clear_latest_pws, ingest_ecowitt_payload
from backend.providers.synoptic import (
    _find_pressure_centers,
    _marching_squares_segments,
    _stitch_segments,
)
from backend.providers.themes import get_theme, list_themes
from backend.providers.wx_bundle import build_wx_bundle


def test_maidenhead_roundtrip():
    # State College, PA -> FN10bt/bs
    grid = latlon_to_maidenhead(40.7934, -77.8600, 6)
    assert grid.startswith("FN10")
    lat, lon = maidenhead_to_latlon(grid)
    assert abs(lat - 40.7934) < 0.05
    assert abs(lon - (-77.8600)) < 0.09

    # Pacific Grove, CA -> CM96bo
    pg = latlon_to_maidenhead(36.6177, -121.9166, 6)
    assert pg.startswith("CM96")
    assert haversine_km(40.79, -77.86, 36.62, -121.92) > 3500


def test_grayline_terminator_structure():
    gl = grayline_terminator()
    assert -24.0 <= gl["subsolar"]["lat"] <= 24.0
    assert -180.0 <= gl["subsolar"]["lon"] <= 180.0
    assert len(gl["terminator_line"]) > 100
    assert len(gl["night_polygon"]) > len(gl["terminator_line"])


def test_openx6x00_themes_load_and_normalize():
    themes = list_themes()
    ids = [t["id"] for t in themes]
    assert "signal_lab" in ids
    assert "ops_room" in ids
    assert "nerv" in ids
    assert "night" in ids
    assert "codec" in ids
    assert "holo" in ids

    nerv = get_theme("nerv")
    assert nerv["css"]["--bg"].startswith("#")
    assert len(nerv["waterfall"]) >= 5


def test_marching_squares_and_hl_detection():
    lats = [30.0, 35.0, 40.0, 45.0, 50.0]
    lons = [-90.0, -85.0, -80.0, -75.0, -70.0]
    # Synthetic low at center (40N, 80W = 996 hPa) surrounded by 1018 hPa
    grid = [
        [1020.0, 1018.0, 1016.0, 1018.0, 1022.0],
        [1018.0, 1010.0, 1004.0, 1010.0, 1019.0],
        [1016.0, 1004.0, 996.0, 1004.0, 1017.0],
        [1018.0, 1010.0, 1004.0, 1010.0, 1019.0],
        [1021.0, 1018.0, 1016.0, 1019.0, 1023.0],
    ]
    segs = _marching_squares_segments(lats, lons, grid, 1008.0)
    assert len(segs) >= 4
    lines = _stitch_segments(segs)
    assert len(lines) >= 1
    centers = _find_pressure_centers(lats, lons, grid)
    assert any(c["type"] == "L" and c["hpa"] == 996.0 for c in centers)


def test_ecowitt_pws_ingest():
    clear_latest_pws()
    r = ingest_ecowitt_payload(
        {
            "stationtype": "WS-2902C",
            "tempf": "34.0",
            "humidity": "70",
            "baromrelin": "29.95",
            "windspeedmph": "12.0",
            "windgustmph": "20.0",
            "winddir": "315",
        }
    )
    assert r["station_name"] == "WS-2902C"
    assert abs(r["temp_f"] - 34.0) < 0.2
    assert 1013.0 < r["baro_hpa"] < 1016.0
    assert r["wind_kt"] > 10.0
    clear_latest_pws()


def test_wx_bundle_compression_metrics():
    weather = {
        "fetched_at": "2026-12-30T19:00:00Z",
        "location": {"name": "State College, PA", "grid": "FN10bt", "icao": "KUNV", "lat": 40.79, "lon": -77.86},
        "current": {
            "temp_c": 1.1,
            "dewp_c": -3.3,
            "feels_c": -4.4,
            "humidity": 72,
            "baro_hpa": 1014.2,
            "baro_trend_3h": -2.4,
            "wind_dir_card": "NW",
            "wind_kt": 14.0,
            "gust_kt": 22.0,
            "precip_prob": 40,
            "ceiling_ft": 3200,
            "visibility_sm": 6.0,
            "flight_cat": "VFR",
            "condition_abbr": "SN-",
        },
        "metar": {"icao": "KUNV", "raw_metar": "KUNV 301853Z 31014G22KT 6SM -SN BKN032 01/M03 A2995"},
        "alerts": [],
        "grid_48h": [
            {"label": "+06h", "temp_c": 0.5, "wind_dir_card": "NW", "wind_kt": 12.0, "precip_prob": 30, "condition_abbr": "OVC"}
        ],
    }
    swx = {"sfi": 148, "sunspots": 112, "kp": 2.0, "a_index": 8, "xray_class": "C1.4", "propagation": {"muf_mhz": 24.6, "bands": []}}
    res = build_wx_bundle(weather, swx, None)
    assert res["bundle"]["v"] == 1
    assert res["metrics"]["effective_ratio"] > 1.0
    assert res["metrics"]["fireball_l4_est_bytes"] < res["metrics"]["compact_json_bytes"]


def test_api_bootstrap_and_health():
    client = TestClient(app)
    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

    b = client.get("/api/bootstrap")
    assert b.status_code == 200
    data = b.json()
    assert len(data["themes"]) >= 6
    assert len(data["stations"]) >= 5
    assert data["active_location"]["grid"]


def test_bilinear_upsample_and_viewport_validation():
    from backend.providers.synoptic import _upsample_grid_bilinear

    lats = [30.0, 35.0, 40.0]
    lons = [-80.0, -75.0, -70.0]
    grid = [
        [1000.0, 1004.0, 1008.0],
        [1004.0, 1008.0, 1012.0],
        [1008.0, 1012.0, 1016.0],
    ]
    ulats, ulons, ugrid = _upsample_grid_bilinear(lats, lons, grid)
    assert len(ulats) == 5
    assert len(ulons) == 5
    assert abs(ugrid[1][1] - 1004.0) < 1e-6
    assert abs(ugrid[2][2] - 1008.0) < 1e-6

    client = TestClient(app)
    # Invalid lat bounds should reject cleanly (422)
    bad = client.get("/api/synoptic/viewport", params={"lat_min": 95, "lat_max": 100, "lon_min": -80, "lon_max": -70})
    assert bad.status_code == 422


def test_degenerate_contour_filtering():
    # Identical-coordinate stub observed in live output
    assert _stitch_segments([((-76.255, 39.5495), (-76.255, 39.5495))]) == []
    # Lone 2-point stub (< 3 vertices)
    assert _stitch_segments([((-76.0, 39.0), (-75.5, 39.0))]) == []
    # Backtrack spike (only 2 distinct vertices)
    assert _stitch_segments([((0.0, 0.0), (1.0, 0.0)), ((1.0, 0.0), (0.0, 0.0))]) == []
    # Valid 3-point chain with interleaved zero-length segment stays intact without duplicates
    valid = _stitch_segments(
        [
            ((0.0, 0.0), (1.0, 0.0)),
            ((1.0, 0.0), (1.0, 0.0)),
            ((1.0, 0.0), (1.0, 1.0)),
        ]
    )
    assert len(valid) == 1
    assert valid[0] == [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]]

    # Exact grid corner matching contour level must not produce zero-length segments
    lats = [39.0, 40.0, 41.0]
    lons = [-77.0, -76.0, -75.0]
    grid = [
        [1012.0, 1011.0, 1010.0],
        [1011.0, 1010.0, 1009.0],
        [1010.0, 1009.0, 1008.0],
    ]
    segs = _marching_squares_segments(lats, lons, grid, 1012.0)
    assert all((a[0] != b[0] or a[1] != b[1]) for a, b in segs)
    assert _stitch_segments(segs) == []


def test_baroclinic_fronts_suppressed_on_small_viewport():
    from backend.providers.synoptic import _derive_baroclinic_fronts

    # 3° x 3° mesoscale viewport: suppress fronts even with extreme gradient & wind
    lats_small = [39.0, 40.0, 41.0, 42.0]
    lons_small = [-79.0, -78.0, -77.0, -76.0]
    temp_grid = [[5.0, 10.0, 15.0, 20.0] for _ in range(4)]
    u_grid = [[25.0] * 4 for _ in range(4)]
    v_grid = [[0.0] * 4 for _ in range(4)]
    assert _derive_baroclinic_fronts(lats_small, lons_small, temp_grid, u_grid, v_grid, []) == []

    # 9° x 9° synoptic domain: strong advection should derive cold front
    lats_big = [36.0, 39.0, 42.0, 45.0]
    lons_big = [-84.0, -81.0, -78.0, -75.0]
    temp_big = [[0.0, 8.0, 16.0, 24.0] for _ in range(4)]
    fronts = _derive_baroclinic_fronts(lats_big, lons_big, temp_big, u_grid, v_grid, [])
    assert any(f["type"] == "cold" and len(f["coordinates"]) >= 3 for f in fronts)


def test_metar_condition_reconciliation():
    from backend.providers.weather import _decode_metar_ceiling, _reconcile_condition

    # Clear/BKN METAR overrides pure cloud-cover Open-Meteo OVC
    assert _reconcile_condition(3, "Overcast", "OVC", {"cloud_cover": "CLR", "wx_string": ""}) == (
        "Clear Sky",
        "CLR",
    )
    assert _reconcile_condition(3, "Overcast", "OVC", {"cloud_cover": "BKN", "wx_string": ""}) == (
        "Mostly Cloudy",
        "BKN",
    )
    assert _reconcile_condition(0, "Clear Sky", "CLR", {"cloud_cover": "OVC", "wx_string": ""}) == (
        "Overcast",
        "OVC",
    )
    # Keep Open-Meteo precip/snow when METAR omits wxString
    assert _reconcile_condition(71, "Light Snow", "SN-", {"cloud_cover": "OVC", "wx_string": ""}) == (
        "Light Snow",
        "SN-",
    )
    assert _reconcile_condition(63, "Moderate Rain", "RA", {"cloud_cover": "BKN", "wx_string": ""}) == (
        "Moderate Rain",
        "RA",
    )
    # Active METAR wx_string takes precedence over model
    assert _reconcile_condition(3, "Overcast", "OVC", {"cloud_cover": "OVC", "wx_string": "-SN BR"}) == (
        "Light Snow",
        "SN-",
    )
    assert _reconcile_condition(3, "Overcast", "OVC", {"cloud_cover": "OVC", "wx_string": "+RA"}) == (
        "Heavy Rain",
        "RA+",
    )
    assert _reconcile_condition(0, "Clear Sky", "CLR", {"cloud_cover": "CLR", "wx_string": "FG"}) == (
        "Fog",
        "FG",
    )
    # Ceiling cover ranking must not downgrade SCT to FEW
    assert _decode_metar_ceiling([{"cover": "SCT", "base": 2500}, {"cover": "FEW", "base": 6000}]) == (
        None,
        "SCT",
    )


def test_bounded_cache_eviction_and_stale_fallbacks(monkeypatch):
    import asyncio
    import time
    import httpx
    from backend.providers import space_weather, synoptic, weather

    # 1. Bounded LRU eviction
    weather._CACHE.clear()
    for i in range(weather._CACHE_MAX_ENTRIES + 25):
        weather._cache_set(f"k:{i}", i)
    assert len(weather._CACHE) == weather._CACHE_MAX_ENTRIES
    assert "k:0" not in weather._CACHE
    assert f"k:{weather._CACHE_MAX_ENTRIES + 24}" in weather._CACHE
    weather._CACHE.clear()

    # 2. weather.fetch_open_meteo stale-on-429
    om_key = "om:40.790:-77.860:best_match"
    om_stale = {"current": {"temperature_2m": 5.5}, "hourly": {}, "daily": {}}
    weather._CACHE[om_key] = (time.monotonic() - 999.0, om_stale)

    def om_429_handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(429, json={"error": True})

    # 3. weather.fetch_nws_alerts stale-on-503 (must not overwrite with [])
    nws_key = "nws:40.7900:-77.8600"
    nws_stale = [{"id": "a1", "event": "Winter Weather Advisory"}]
    weather._CACHE[nws_key] = (time.monotonic() - 999.0, nws_stale)

    def nws_503_handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(503, text="Service Unavailable")

    # 4. weather.fetch_metar_taf stale-on-502
    metar_key = "metar:KUNV"
    metar_stale = {"icao": "KUNV", "raw_metar": "KUNV 010000Z 00000KT CLR", "raw_taf": "TAF KUNV"}
    weather._CACHE[metar_key] = (time.monotonic() - 999.0, metar_stale)

    def avwx_502_handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(502, text="Bad Gateway")

    # 5. space_weather stale-on-all-fail
    space_weather._CACHE.clear()
    swpc_stale = {
        "sfi": [{"flux": 155}],
        "kp": [["time_tag", "kp", "a_running"], ["2026-12-30", "3.0", "15"]],
        "wind": None,
        "mag": None,
        "xray": None,
        "scales": None,
        "sunspots": None,
    }
    space_weather._CACHE["swpc_raw"] = (time.monotonic() - 999.0, swpc_stale)

    async def run_stale_checks():
        async with httpx.AsyncClient(transport=httpx.MockTransport(om_429_handler)) as c:
            res = await weather.fetch_open_meteo(40.79, -77.86, client=c)
            assert res == om_stale
        async with httpx.AsyncClient(transport=httpx.MockTransport(nws_503_handler)) as c:
            alerts = await weather.fetch_nws_alerts(40.79, -77.86, client=c)
            assert alerts == nws_stale
            assert weather._CACHE[nws_key][1] == nws_stale
        async with httpx.AsyncClient(transport=httpx.MockTransport(avwx_502_handler)) as c:
            metar = await weather.fetch_metar_taf("KUNV", 40.79, -77.86, client=c)
            assert metar == metar_stale
            swx = await space_weather.get_space_weather(40.79, -77.86, client=c)
            assert swx["sfi"] == 155.0
            assert swx["kp"] == 3.0

    asyncio.run(run_stale_checks())
    weather._CACHE.clear()
    space_weather._CACHE.clear()

    # 6. synoptic cold-start 429 falls back cleanly to lighter single-batch grid
    synoptic._CACHE.clear()
    synoptic._RAW_GRIDS.clear()
    synoptic._OM_COORDS_WINDOW.clear()
    synoptic._OM_COOLDOWN_UNTIL = 0.0
    monkeypatch.setattr(synoptic, "USE_GLOBAL_GFS", False)
    call_sizes: list[int] = []

    def syn_429_fallback_handler(req: httpx.Request) -> httpx.Response:
        if "open-meteo.com" in str(req.url):
            lats = [float(x) for x in req.url.params["latitude"].split(",")]
            call_sizes.append(len(lats))
            if len(lats) > 70:
                return httpx.Response(429, json={"error": True})
            payload = [
                {
                    "current": {
                        "pressure_msl": 1004.0 + (i % 9) * 2.0,
                        "wind_speed_10m": 18.0,
                        "wind_direction_10m": 290.0,
                        "temperature_2m": 4.0 + (i // 9) * 1.5,
                    }
                }
                for i in range(len(lats))
            ]
            return httpx.Response(200, json=payload)
        if "rainviewer.com" in str(req.url):
            return httpx.Response(200, json={"host": "https://tilecache.rainviewer.com", "radar": {"past": [], "nowcast": []}})
        return httpx.Response(200, json=[])

    async def run_syn_checks():
        async with httpx.AsyncClient(transport=httpx.MockTransport(syn_429_fallback_handler)) as c:
            out = await synoptic.get_synoptic_map(40.8, -77.9, client=c)
            assert out["grid_resolution"] == "7x9"
            assert out["grid_points"] == 63
            assert len(out["wind_barbs"]) == 63
            assert out["isobar_step_hpa"] == 2
            assert len(out["isobars"]) >= 1
            for iso in out["isobars"]:
                for line in iso["lines"]:
                    assert len(line) >= 3

            # Small mesoscale viewport (<6 deg) serves locally re-contoured cached slice during cooldown
            # with the same 2 hPa interval, and suppresses synoptic fronts
            vp = await synoptic.get_synoptic_viewport(39.0, 42.0, -79.0, -76.0, zoom=8.0, client=c)
            assert vp["grid_resolution"] in ("11x13 (cached)", "9x11", "7x9", "5x7")
            assert len(vp["wind_barbs"]) >= 35
            assert vp["isobar_step_hpa"] == 2
            assert len(vp["isobars"]) >= 1
            assert vp["fronts"] == []

    asyncio.run(run_syn_checks())
    assert any(s > 70 for s in call_sizes)
    assert 63 in call_sizes
    synoptic._CACHE.clear()
    synoptic._RAW_GRIDS.clear()
    synoptic._OM_COORDS_WINDOW.clear()
    synoptic._OM_COOLDOWN_UNTIL = 0.0


def test_meso_grid_never_disappears_under_sustained_429(monkeypatch):
    import asyncio
    import httpx
    from backend.providers import synoptic

    synoptic._CACHE.clear()
    synoptic._RAW_GRIDS.clear()
    synoptic._OM_COORDS_WINDOW.clear()
    synoptic._OM_COOLDOWN_UNTIL = 0.0
    monkeypatch.setattr(synoptic, "USE_GLOBAL_GFS", False)

    # Phase 1: regional fetch succeeds; Phase 2: Open-Meteo returns hard 429 on EVERY request
    state = {"hard_429": False}

    def handler(req: httpx.Request) -> httpx.Response:
        if "open-meteo.com" in str(req.url):
            if state["hard_429"]:
                return httpx.Response(429, json={"error": True, "reason": "Minutely API request limit exceeded"})
            lats = [float(x) for x in req.url.params["latitude"].split(",")]
            return httpx.Response(
                200,
                json=[
                    {
                        "current": {
                            "pressure_msl": 1008.0 + (i % 17) * 1.1 + (i // 17) * 0.4,
                            "wind_speed_10m": 14.0 + (i % 5),
                            "wind_direction_10m": 285.0,
                            "temperature_2m": 3.0 + (i // 17) * 0.6,
                        }
                    }
                    for i in range(len(lats))
                ],
            )
        if "rainviewer.com" in str(req.url):
            return httpx.Response(200, json={"host": "https://tilecache.rainviewer.com", "radar": {"past": [], "nowcast": []}})
        return httpx.Response(200, json=[])

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
            reg = await synoptic.get_synoptic_map(40.8, -77.9, client=c)
            assert len(reg["wind_barbs"]) == 221
            assert len(reg["isobars"]) >= 2

            # Now simulate aggressive map panning after hitting Open-Meteo 429
            state["hard_429"] = True
            for bbox in [
                (39.2, 42.4, -80.2, -75.4, 7.2),
                (40.1, 41.5, -78.9, -76.8, 9.8),
                (40.5, 41.1, -78.3, -77.3, 12.5),
                (38.5, 41.8, -79.5, -75.0, 6.8),
            ]:
                vp = await synoptic.get_synoptic_viewport(*bbox, client=c)
                assert len(vp["wind_barbs"]) == 143
                assert len(vp["isobars"]) >= 1
                assert vp["grid_resolution"] == "11x13 (cached)"

    asyncio.run(run())
    synoptic._CACHE.clear()
    synoptic._RAW_GRIDS.clear()
    synoptic._OM_COORDS_WINDOW.clear()
    synoptic._OM_COOLDOWN_UNTIL = 0.0


def test_gfs_global_idx_parser_and_antimeridian_slicer():
    import numpy as np
    from backend.providers import gfs_global

    sample_idx = "\n".join(
        [
            "1:0:d=2026123018:PRMSL:mean sea level:anl:",
            "2:878119:d=2026123018:CLWMR:hybrid level 1:anl:",
            "579:406500000:d=2026123018:APTMP:2 m above ground:anl:",
            "580:407363753:d=2026123018:TMP:2 m above ground:anl:",
            "581:408240048:d=2026123018:SPFH:2 m above ground:anl:",
            "585:411670805:d=2026123018:UGRD:10 m above ground:anl:",
            "586:412636922:d=2026123018:VGRD:10 m above ground:anl:",
            "587:413584253:d=2026123018:GUST:surface:anl:",
        ]
    )
    ranges = gfs_global._parse_idx_ranges(sample_idx)
    assert set(ranges.keys()) == {"prmsl", "tmp2m", "u10", "v10"}
    assert ranges["prmsl"] == (0, 878118)
    assert ranges["tmp2m"] == (407363753, 408240047)
    assert ranges["u10"] == (411670805, 412636921)
    assert ranges["v10"] == (412636922, 413584252)

    # Synthetic 721x1440 global grid (lat -90..+90, lon -180..+179.75)
    lats = np.linspace(-90.0, 90.0, 721, dtype=np.float32)[:, None]
    lons = np.linspace(-180.0, 179.75, 1440, dtype=np.float32)[None, :]
    prmsl = (1012.0 + 12.0 * np.cos(np.radians(lats * 2.0)) * np.cos(np.radians(lons))).astype(np.float32)
    tmp2m = (15.0 - 0.3 * np.abs(lats) + 0.0 * lons).astype(np.float32)
    u10 = np.full((721, 1440), 10.0, dtype=np.float32)
    v10 = np.full((721, 1440), -5.0, dtype=np.float32)
    state = {
        "cycle_label": "2026-12-30 18Z",
        "cycle_short": "18Z",
        "fetched_at": "2026-12-30T18:00:00+00:00",
        "prmsl": prmsl,
        "tmp2m": tmp2m,
        "u10": u10,
        "v10": v10,
    }

    # Slice across the antimeridian (170E to 190E = 170W)
    sl = gfs_global.slice_gfs_region(
        state, lat_min=20.0, lat_max=45.0, lon_min=170.0, lon_max=190.0, barb_ny=11, barb_nx=13
    )
    assert len(sl["barb_pressure"]) == 11
    assert len(sl["barb_pressure"][0]) == 13
    assert len(sl["contour_lats"]) >= 21
    assert sl["native_points"] > 1000


def test_atomic_config_save_concurrent(tmp_path, monkeypatch):
    import json
    from concurrent.futures import ThreadPoolExecutor
    from backend.providers import config_store

    cfg_dir = tmp_path / ".hf-signal-lab"
    cfg_path = cfg_dir / "config.json"
    monkeypatch.setattr(config_store, "CONFIG_DIR", cfg_dir)
    monkeypatch.setattr(config_store, "CONFIG_PATH", cfg_path)

    def write_worker(i: int):
        cfg = config_store.default_config()
        cfg["callsign"] = f"W{i:03d}XYZ"
        cfg["radio"]["vfo_a_hz"] = 7000000 + i
        config_store.save_config(cfg)
        raw = cfg_path.read_text(encoding="utf-8")
        parsed = json.loads(raw)
        assert "callsign" in parsed

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(write_worker, range(24)))

    final = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert final["callsign"].startswith("W")
    assert list(cfg_dir.glob("*.tmp")) == []


def test_lifespan_shared_client_and_validation():
    # PWS falsy zero values (0F, 0% RH) must not fall back to indoor readings
    clear_latest_pws()
    r = ingest_ecowitt_payload(
        {"tempf": 0, "tempinf": 71.0, "humidity": 0, "humidityin": 45, "baromrelin": 30.0}
    )
    assert r["temp_f"] == 32.0 - 32.0
    assert r["humidity"] == 0.0
    clear_latest_pws()

    # Lifespan creates & closes shared AsyncClient; malformed JSON yields 400 (not 500)
    with TestClient(app) as client:
        assert app.state.http_client is not None
        assert not app.state.http_client.is_closed
        bad_patch = client.patch(
            "/api/config",
            content=b"{not-json",
            headers={"content-type": "application/json"},
        )
        assert bad_patch.status_code == 400
        bad_pws = client.post(
            "/api/pws/ecowitt",
            content=b"{bad-json",
            headers={"content-type": "application/json"},
        )
        assert bad_pws.status_code == 400
        bad_loc = client.post("/api/locations", json={"name": "Bad", "lat": 999, "lon": 0})
        assert bad_loc.status_code == 422
    assert app.state.http_client is None


def test_wx_grid_v2_roundtrip_and_decode_api():
    import base64
    from backend.providers.wx_bundle import build_wx_bundle, decode_wx_grid_v2, encode_wx_grid_v2

    weather = {
        "fetched_at": "2026-12-30T18:00:00+00:00",
        "location": {"name": "Pacific Grove", "lat": 36.62, "lon": -121.92, "grid": "CM96bo", "icao": "KMRY"},
        "current": {
            "temp_c": 12.6, "dewp_c": 9.1, "feels_c": 12.1, "humidity": 79,
            "baro_hpa": 1018.4, "baro_trend_3h": -1.2, "wind_dir_deg": 310,
            "wind_dir_card": "NW", "wind_kt": 14, "gust_kt": 22, "precip_prob": 25,
            "ceiling_ft": 4500, "visibility_sm": 10.0, "flight_cat": "VFR",
            "condition": "Partly Cloudy", "condition_abbr": "P/CL",
        },
        "metar": {"icao": "KMRY", "flight_cat": "VFR"},
        "alerts": [{"severity": "Moderate", "event": "Small Craft Advisory", "expires": "2026-12-31T06:00:00Z"}],
        "grid_48h": [
            {"label": "+03h", "temp_c": 13.0, "wind_kt": 12, "wind_dir_card": "NW", "precip_prob": 20, "condition_abbr": "P/CL"},
            {"label": "+06h", "temp_c": 11.2, "wind_kt": 10, "wind_dir_card": "NNW", "precip_prob": 35, "condition_abbr": "CLDY"},
        ],
    }
    swx = {
        "sfi": 152.0, "sunspots": 98, "kp": 3.3, "a_index": 14, "xray_class": "C1.4",
        "propagation": {
            "muf_mhz": 24.6,
            "bands": [
                {"band": "80m", "now": "GOOD"}, {"band": "40m", "now": "OPEN"},
                {"band": "30m", "now": "OPEN"}, {"band": "20m", "now": "OPEN"},
                {"band": "15m", "now": "FAIR"}, {"band": "10m", "now": "POOR"},
            ],
        },
    }
    barbs = []
    for j in range(9):
        for i in range(11):
            barbs.append({
                "lat": 32.0 + j * 1.2,
                "lon": -127.0 + i * 1.1,
                "pressure_hpa": 1006.0 + j * 1.5 + i * 0.8,
                "temp_c": 8.0 + j * 0.7,
                "speed_kt": 12.0 + (i % 5) * 3.0,
                "dir_deg": 295.0,
            })
    syn = {
        "bounds": {"lat_min": 32.0, "lat_max": 41.6, "lon_min": -127.0, "lon_max": -116.0},
        "wind_barbs": barbs,
        "centers": [{"type": "H", "lat": 39.2, "lon": -119.3, "hpa": 1024.5}],
    }

    encoded = encode_wx_grid_v2(weather, swx, syn)
    assert encoded["version"] == 2
    assert encoded["compressed_bytes"] < encoded["raw_bytes"]
    assert encoded["grid_dims"] == [9, 11]
    assert len(encoded["crc32_hex"]) == 8

    decoded = decode_wx_grid_v2(encoded["wire_b64"])
    assert decoded["crc_ok"] is True
    assert decoded["qth"]["grid"] == "CM96bo"
    assert decoded["synoptic"] is not None
    assert decoded["synoptic"]["ny"] == 9 and decoded["synoptic"]["nx"] == 11
    assert abs(decoded["synoptic"]["pressure_hpa"][0][0] - 1006.0) <= 0.25
    assert len(decoded["synoptic"]["centers"]) == 1

    # 1-bit RF corruption must fail CRC-32 verification
    raw_wire = bytearray(base64.b64decode(encoded["wire_b64"]))
    raw_wire[-1] ^= 0x01
    bad_b64 = base64.b64encode(bytes(raw_wire)).decode("ascii")
    try:
        decode_wx_grid_v2(bad_b64)
        assert False, "Expected ValueError on tampered CRC"
    except ValueError:
        pass

    # build_wx_bundle attaches v2_binary without breaking existing metrics
    bundle_out = build_wx_bundle(weather, swx, syn)
    assert bundle_out["v2_binary"]["crc32_hex"] == encoded["crc32_hex"]

    # Endpoint check
    with TestClient(app) as client:
        ok_resp = client.post("/api/wx-bundle/decode", json={"wire_b64": encoded["wire_b64"]})
        assert ok_resp.status_code == 200
        assert ok_resp.json()["crc_ok"] is True
        bad_resp = client.post("/api/wx-bundle/decode", json={"wire_b64": bad_b64})
        assert bad_resp.status_code == 400


def test_gfs_point_sampler_and_hrrr_conus_helpers():
    import numpy as np
    from backend.providers import gfs_global, hrrr_conus

    # GFS point sampler: pure westerly wind (u=+10 m/s, v=0 -> blowing FROM 270° W)
    state = {
        "cycle_label": "2026-12-30 18Z",
        "cycle_short": "18Z",
        "fhr": 12,
        "valid_time": "2026-12-31T06:00:00Z",
        "prmsl": np.full((721, 1440), 1015.5, dtype=np.float32),
        "tmp2m": np.full((721, 1440), 10.0, dtype=np.float32),
        "u10": np.full((721, 1440), 10.0, dtype=np.float32),
        "v10": np.zeros((721, 1440), dtype=np.float32),
    }
    pt = gfs_global.sample_gfs_point(state, 36.62, -121.92)
    assert abs(pt["pressure_hpa"] - 1015.5) < 0.1
    assert abs(pt["temp_c"] - 10.0) < 0.1
    assert pt["wind_dir_card"] == "W"
    assert abs(pt["wind_dir_deg"] - 270.0) <= 1.0

    # HRRR CONUS viewport check + idx parser + synthetic slice
    assert hrrr_conus.is_conus_viewport(35.0, 38.0, -123.0, -120.0) is True
    assert hrrr_conus.is_conus_viewport(48.0, 52.0, -2.0, 4.0) is False

    hrrr_idx = "\n".join([
        "1:0:d=2026123100:MSLMA:mean sea level:anl:",
        "2:500000:d=2026123100:REFC:entire atmosphere:anl:",
        "71:25000000:d=2026123100:TMP:2 m above ground:anl:",
        "72:25600000:d=2026123100:POT:2 m above ground:anl:",
        "77:28000000:d=2026123100:UGRD:10 m above ground:anl:",
        "78:28700000:d=2026123100:VGRD:10 m above ground:anl:",
        "79:29400000:d=2026123100:WIND:10 m above ground:anl:",
    ])
    hr = hrrr_conus._parse_idx_ranges(hrrr_idx)
    assert set(hr.keys()) == {"prmsl", "tmp2m", "u10", "v10"}

    ny, nx = hrrr_conus.GRID_NY, hrrr_conus.GRID_NX
    hstate = {
        "cycle_label": "2026-12-31 00Z",
        "cycle_short": "00Z",
        "fhr": 0,
        "valid_time": "2026-12-31T00:00:00Z",
        "fetched_at": "2026-12-31T00:10:00+00:00",
        "prmsl": np.full((ny, nx), 1020.0, dtype=np.float32),
        "tmp2m": np.full((ny, nx), 12.5, dtype=np.float32),
        "u10": np.full((ny, nx), 0.0, dtype=np.float32),
        "v10": np.full((ny, nx), -5.0, dtype=np.float32),
    }
    sl = hrrr_conus.slice_hrrr_region(
        hstate, lat_min=36.0, lat_max=37.5, lon_min=-122.5, lon_max=-121.0, barb_ny=9, barb_nx=11
    )
    assert len(sl["barb_pressure"]) == 9 and len(sl["barb_pressure"][0]) == 11
    assert abs(sl["contour_pressure"][0][0] - 1020.0) < 0.05
    assert abs(sl["contour_pressure"][-1][-1] - 1020.0) < 0.05
    hpt = hrrr_conus.sample_hrrr_point(hstate, 36.62, -121.92)
    assert hpt is not None and hpt["wind_dir_card"] == "N"


def test_space_weather_additive_alerts_and_muf24h():
    import asyncio
    import time
    import httpx
    from backend.providers import space_weather

    space_weather._CACHE.clear()
    from datetime import datetime, timedelta, timezone
    now = datetime.now(timezone.utc)
    swpc_storm = {
        "sfi": [{"flux": 185}],
        "kp": [
            ["time_tag", "kp", "a_running"],
            [(now - timedelta(hours=3)).isoformat(), "3.0", "15"],
            [now.isoformat(), "5.3", "48"],
        ],
        "wind": [["time_tag", "density", "speed", "temperature"], ["2026-12-30 15:00:00", "8.0", "620.0", "100000"]],
        "mag": [["time_tag", "bx_gsm", "by_gsm", "bz_gsm", "lon_gsm", "lat_gsm", "bt"], ["2026-12-30 15:00:00", "1", "2", "-8.5", "0", "0", "11.2"]],
        "xray": [
            {"time_tag": (now - timedelta(hours=1)).isoformat(), "energy": "0.1-0.8nm", "flux": 2.4e-5},
            {"time_tag": now.isoformat(), "energy": "0.1-0.8nm", "flux": 4.2e-6},
        ],
        "scales": {"0": {"R": {"Scale": "1", "Text": "minor"}, "S": {"Scale": "0", "Text": "none"}, "G": {"Scale": "1", "Text": "minor"}}},
        "sunspots": [{"ssn": 140}],
    }
    space_weather._CACHE["swpc_raw"] = (time.monotonic(), swpc_storm)

    async def run():
        async with httpx.AsyncClient() as c:
            return await space_weather.get_space_weather(40.79, -77.86, client=c)

    out = asyncio.run(run())
    space_weather._CACHE.clear()

    assert abs(out["kp_delta_3h"] - 2.3) < 0.05
    assert out["xray_peak_class"] == "M2.4"
    assert len(out["storm_alerts"]) >= 3
    assert len(out["muf_24h"]) == 24
    assert out["vhf_status"]["aurora_tone"] in ("warn", "err")


def test_marine_scales_safety_and_wx_v2_marine_roundtrip():
    from backend.providers import marine
    from backend.providers.wx_bundle import decode_wx_grid_v2, encode_wx_grid_v2

    assert marine.beaufort_scale(0.2)["force"] == 0
    assert marine.beaufort_scale(36.0)["force"] == 8
    assert marine.douglas_sea_scale(0.0)["code"] == 0
    assert marine.douglas_sea_scale(3.0)["code"] == 5

    assert marine.compute_marine_safety(0.8, 12.0, 8.0, 11.0, 16.0)["rating"] == "INSUFFICIENT DATA"
    go = marine.compute_marine_safety(0.8, 12.0, 8.0, 11.0, 16.0, alerts=[])
    assert go["rating"] == "GO"
    nogo = marine.compute_marine_safety(3.2, 11.0, 28.0, 35.0, 12.0)
    assert nogo["rating"] == "NO-GO"

    w = {
        "location": {"lat": 36.62, "lon": -121.92, "grid": "CM96bo", "icao": "KMRY"},
        "current": {"temp_c": 13.0, "baro_hpa": 1014.0, "wind_kt": 12, "wind_dir_deg": 300},
    }
    m = {
        "available": True,
        "current": {
            "wave_m": 2.4, "swell_m": 2.1, "swell_period_s": 13.5,
            "swell_dir_deg": 285.0, "sst_c": 14.2,
        },
    }
    enc = encode_wx_grid_v2(w, {}, None, marine=m)
    assert enc["tier_bytes"].get("marine") == 10
    dec = decode_wx_grid_v2(enc["wire_b64"])
    assert dec["marine"] is not None and dec["marine"]["available"] is True
    assert abs(dec["marine"]["current"]["wave_m"] - 2.4) <= 0.1
    assert abs(dec["marine"]["current"]["sst_c"] - 14.2) <= 0.1


def test_hf_rx_store_offgrid_dashboard_and_endpoints(tmp_path, monkeypatch):
    from backend.providers import hf_rx_store
    from backend.providers.wx_bundle import encode_wx_grid_v2

    store_file = tmp_path / "hf_rx_store.json"
    monkeypatch.setattr(hf_rx_store, "HF_RX_STORE_PATH", store_file)

    barbs = [
        {
            "lat": 32.0 + j * 1.5, "lon": -126.0 + i * 1.5,
            "pressure_hpa": 1004.0 + j * 1.8 + i * 0.9,
            "temp_c": 9.0 + j * 0.6, "speed_kt": 14.0, "dir_deg": 305.0,
        }
        for j in range(7) for i in range(9)
    ]
    w = {
        "fetched_at": "2026-12-31T02:00:00+00:00",
        "location": {"name": "Monterey Offshore", "lat": 36.62, "lon": -121.92, "grid": "CM96bo", "icao": "KMRY"},
        "current": {"temp_c": 12.5, "dewp_c": 9.0, "baro_hpa": 1012.4, "wind_kt": 15, "wind_dir_deg": 305, "flight_cat": "VFR"},
        "grid_48h": [
            {"label": "+06h", "temp_c": 11.5, "wind_kt": 14, "wind_dir_card": "NW", "precip_prob": 20, "condition_abbr": "P/CL"},
            {"label": "+24h", "temp_c": 14.0, "wind_kt": 10, "wind_dir_card": "W", "precip_prob": 10, "condition_abbr": "CLR"},
        ],
    }
    syn = {
        "bounds": {"lat_min": 32.0, "lat_max": 41.0, "lon_min": -126.0, "lon_max": -114.0},
        "wind_barbs": barbs,
        "centers": [{"type": "L", "lat": 33.5, "lon": -124.5, "hpa": 1005.0}],
    }
    m = {"available": True, "current": {"wave_m": 1.8, "swell_m": 1.6, "swell_period_s": 12.0, "swell_dir_deg": 290, "sst_c": 13.8}}
    enc = encode_wx_grid_v2(w, {"sfi": 140, "kp": 2.3, "propagation": {"muf_mhz": 21.0}}, syn, marine=m)

    with TestClient(app) as client:
        r_ing = client.post(
            "/api/wx-bundle/ingest",
            json={"wire_b64": enc["wire_b64"], "from_callsign": "NMC-WX", "station_name": "Pt. Reyes"},
        )
        assert r_ing.status_code == 200
        body = r_ing.json()
        pkt_id = body["packet"]["id"]
        dash = body["dashboard"]
        assert dash["hf_rx_meta"]["active"] is True
        assert dash["hf_rx_meta"]["from_callsign"] == "NMC-WX"
        assert len(dash["synoptic"]["isobars"]) >= 2
        assert dash["synoptic"]["isobar_step_hpa"] == 2
        assert len(dash["weather"]["hourly"]) >= 24
        assert dash["marine"]["available"] is True

        r_list = client.get("/api/hf-rx")
        assert r_list.status_code == 200
        assert len(r_list.json()["packets"]) == 1
        assert len(r_list.json()["pins"]) == 1

        r_dash = client.get(f"/api/hf-rx/{pkt_id}/dashboard")
        assert r_dash.status_code == 200
        assert r_dash.json()["hf_rx_meta"]["packet_id"] == pkt_id

        r_del = client.delete(f"/api/hf-rx/{pkt_id}")
        assert r_del.status_code == 200
        assert len(r_del.json()["packets"]) == 0


def test_winlink_route_and_offline_geo_endpoints():
    from backend.providers import route_weather

    rw_head = route_weather.relative_wind_analysis(course_deg=90.0, wind_from_deg=90.0, wind_kt=20.0)
    assert rw_head["point_of_sail"] == "DEAD AHEAD" and rw_head["headwind_kt"] > 19.0
    rw_tail = route_weather.relative_wind_analysis(course_deg=90.0, wind_from_deg=270.0, wind_kt=20.0)
    assert rw_tail["point_of_sail"] == "RUNNING / TAILWIND" and rw_tail["headwind_kt"] < -19.0

    with TestClient(app) as client:
        cat = client.get("/api/winlink/catalog")
        assert cat.status_code == 200 and len(cat.json()["products"]) >= 10

        est = client.post(
            "/api/winlink/saildocs-estimate",
            json={"lat_min": 30, "lat_max": 42, "lon_min": -130, "lon_max": -118, "res_deg": 0.5, "hours": [0, 12, 24], "fields": ["PRMSL", "WIND"]},
        )
        assert est.status_code == 200
        assert "send gfs:" in est.json()["saildocs_cmd"]

        presets = client.get("/api/route/presets")
        assert presets.status_code == 200 and "monterey_santa_barbara" in presets.json()["presets"]

        coast = client.get("/api/geo/coastlines")
        assert coast.status_code == 200 and coast.json()["type"] == "FeatureCollection"
        assert len(coast.json()["features"]) >= 40

        grat = client.get("/api/geo/graticule?step=15")
        assert grat.status_code == 200 and len(grat.json()["features"]) >= 20

        ready = client.get("/api/offline/readiness")
        assert ready.status_code == 200 and 0 <= ready.json()["ready_score_pct"] <= 100
