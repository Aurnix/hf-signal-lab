"""Keep settings saved during an asynchronous location lookup."""
from fastapi.testclient import TestClient

from backend import main
from backend.providers import config_store as settings


def test_location_lookup_keeps_changes_saved_during_geocoding(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "CONFIG_DIR", tmp_path)
    monkeypatch.setattr(settings, "CONFIG_PATH", tmp_path / "config.json")
    client = TestClient(main.app)

    async def nearest(lat, lon, *, client):
        concurrent = settings.load_config()
        concurrent["units"] = "metric"
        settings.add_location(concurrent, {"id": "other", "lat": 32, "lon": -100})
        return {"icao": "KSEA"}

    monkeypatch.setattr(main, "find_nearest_metar_station", nearest)
    response = client.post("/api/locations", json={"name": "New", "lat": 47.6, "lon": -122.3, "make_active": False})
    assert response.status_code == 200
    created = response.json()["location"]
    saved = settings.load_config()
    assert saved == response.json()["config"]
    assert created["icao"] == "KSEA" and created in saved["locations"]
    assert saved["units"] == "metric" and saved["active_location_id"] == "other"
    assert any(loc["id"] == "other" for loc in saved["locations"])
