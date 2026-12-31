from fastapi.testclient import TestClient

from backend.main import app
from backend.providers import config_store as config


def test_unit_preferences_roundtrip_and_invalid_patch_is_atomic(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CONFIG_DIR", tmp_path)
    monkeypatch.setattr(config, "CONFIG_PATH", tmp_path / "config.json")
    mixed = dict(temperature="°F", wind="mph", pressure="inHg", distance="km",
                 visibility="sm", height="m", ceiling="ft", rain="in", snow="cm")
    client = TestClient(app)
    for units in ("imperial", "metric", "aviation", mixed):
        response = client.patch("/api/config", json={"units": units})
        assert response.status_code == 200
        assert response.json()["config"]["units"] == config.load_config()["units"] == units
    before = config.load_config()
    for invalid in ("custom", None, {}, {"wind": "mph"}, dict(mixed, wind="ft"),
                    dict(mixed, temperature=[]), dict(mixed, extra=True)):
        response = client.patch("/api/config", json={"units": invalid, "callsign": "CHANGED"})
        assert response.status_code == 400
        assert config.load_config() == before
