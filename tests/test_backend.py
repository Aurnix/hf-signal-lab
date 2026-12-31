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
