"""Coverage regressions for reconstructed WX2 forecasts. No network required."""

from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.providers import hf_rx_store as rx
from backend.providers.wx_bundle import decode_wx_grid_v2, encode_wx_grid_v2


BASE = datetime(2026, 12, 31, 22, 15, tzinfo=timezone.utc)
CURRENT = {"temp_c": 11.0, "wind_kt": 17, "wind_dir_deg": 315, "baro_hpa": 1008.3}


@pytest.mark.parametrize("end", [0, 6, 24, 48])
def test_received_coverage_survives_ingest_and_reload(tmp_path, monkeypatch, end):
    monkeypatch.setattr(rx, "HF_RX_STORE_PATH", tmp_path / "rx.json")
    slots = [
        {"label": f"+{h:02d}h", "temp_c": 11 + h / 2, "wind_kt": 14,
         "wind_dir_card": "NE", "precip_prob": 10, "condition_abbr": "CLR"}
        for h in range(6, end + 1, 6)
    ]
    weather = {
        "fetched_at": BASE.isoformat(),
        "location": {"name": "Test", "lat": 36.62, "lon": -121.92, "grid": "CM96bo", "icao": "KMRY"},
        "current": CURRENT,
        "grid_48h": slots,
    }
    frame = encode_wx_grid_v2(weather, {}, None)
    # These local endpoints do not require application startup or GFS warm-up.
    client = TestClient(app)
    try:
        response = client.post("/api/wx-bundle/ingest", json={"wire_b64": frame["wire_b64"]})
        assert response.status_code == 200, response.text
        result = response.json()
        reloaded = client.get(f"/api/hf-rx/{result['packet']['id']}/dashboard")
        assert reloaded.status_code == 200
    finally:
        client.close()

    assert result["packet"]["crc32_hex"] == decode_wx_grid_v2(frame["wire_b64"])["crc32_hex"]
    for dash in (result["dashboard"], reloaded.json()):
        wx = dash["weather"]
        assert wx["current"]["temp_c"] == 11.0
        assert wx["current"]["wind_kt"] == 17
        assert [r["label"] for r in wx["grid_48h"]] == [r["label"] for r in slots]
        hours = wx["hourly"]
        assert [r["offset_h"] for r in hours] == (list(range(end + 1)) if end else [])
        if end:
            assert hours[-1]["temp_c"] == slots[-1]["temp_c"]
            assert hours[3]["temp_c"] == 12.5
            assert hours[3]["wind_dir_deg"] == 0
            assert hours[3]["time"] == "2027-01-01T01:15"
            assert wx["grid_48h"][0]["time"] == "2027-01-01T04:15"


def test_sparse_forecast_ends_at_last_received_slot():
    slots = [
        {"label": "+24h", "temp_c": 20},
        {"label": "+06h", "temp_c": 10},
        {"label": "6H", "temp_c": 12},
        {"label": "+48h"},
    ]
    hours, grid = rx._reconstruct_hourly_and_grid48(CURRENT, slots, BASE)
    assert [r["label"] for r in grid] == ["+06h", "+24h"]
    assert len(hours) == 25
    assert hours[6]["temp_c"] == 12
    assert hours[15]["temp_c"] == 16
    assert hours[-1]["temp_c"] == 20


@pytest.mark.parametrize("label", ["+00h", "broken", "", "+72h", "-12h", None])
def test_unusable_time_cannot_create_a_forecast(label):
    assert rx._reconstruct_hourly_and_grid48(CURRENT, [{"label": label, "temp_c": 16}], BASE) == ([], [])


def test_calm_zero_degree_slot_counts_as_data():
    hours, grid = rx._reconstruct_hourly_and_grid48(
        CURRENT, [{"label": "+03h", "temp_c": 0, "wind_kt": 0, "precip_prob": 0}], BASE
    )
    assert len(hours) == 4 and len(grid) == 1
    assert hours[-1]["temp_c"] == hours[-1]["wind_kt"] == hours[-1]["precip_prob"] == 0

def test_inbox_ids_distinguish_sources_with_identical_payloads(tmp_path, monkeypatch):
    monkeypatch.setattr(rx, "HF_RX_STORE_PATH", tmp_path / "inbox.json")
    frame = encode_wx_grid_v2({
        "fetched_at": BASE.isoformat(),
        "location": {"name": "Test", "lat": 36.62, "lon": -121.92, "grid": "CM96bo"},
        "current": CURRENT,
    }, {}, None)
    client = TestClient(app)
    try:
        def archive(origin):
            response = client.post("/api/wx-bundle/ingest", json={
                "wire_b64": frame["wire_b64"], "from_callsign": "TEST", "origin": origin,
            })
            assert response.status_code == 200, response.text
            return response.json()["packet"]

        first = archive("import")
        second = archive("local_weather")
        assert first["crc32_hex"] == second["crc32_hex"]
        assert first["id"] != second["id"]
        assert archive("import")["id"] == first["id"]
        before = client.get("/api/hf-rx").json()
        assert [p["id"] for p in before["packets"]] == [first["id"], second["id"]]
        assert before["packets"][0]["qth"]["timestamp"] == int(BASE.timestamp())
        removed = client.delete("/api/hf-rx/" + first["id"])
        assert removed.status_code == 200
        after = client.get("/api/hf-rx").json()
        assert [p["id"] for p in after["packets"]] == [second["id"]]
        assert [p["packet_id"] for p in after["pins"]] == [second["id"]]
        assert client.get("/api/hf-rx/" + first["id"] + "/dashboard").status_code == 404
        assert client.get("/api/hf-rx/" + second["id"] + "/dashboard").status_code == 200
    finally:
        client.close()
