import json

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from backend.providers import sky_assistant as sky

app = FastAPI()
app.include_router(sky.router)
LOCAL = "http://127.0.0.1:18767"
QUESTION = {"question": "Pressure?", "snapshot": "993 hPa", "model": "local:latest"}
MODEL = {"name": "local:latest", "details": {"format": "gguf"}, "size": 1000000}


def client(host="127.0.0.1", origin=LOCAL):
    return TestClient(app, base_url=LOCAL, client=(host, 41000),
                      headers={"Origin": origin, "X-Skywave": "assistant"})


def test_reject_nonlocal_and_other_origins(monkeypatch):
    async def never(*args):
        pytest.fail("should not contact a model")
    monkeypatch.setattr(sky, "_ollama", never)
    for api in [client(host="192.0.2.5"), client(origin="https://example.org")]:
        assert api.post("/api/assistant/models").status_code == 403
        assert api.post("/api/assistant/ask", json=QUESTION).status_code == 403
    assert client().post("/api/assistant/models", headers={"X-Skywave": ""}).status_code == 403
    for bad in [dict(question=" "), dict(question="q"*501), dict(url="http://example.org")]:
        assert client().post("/api/assistant/ask", json=QUESTION | bad).status_code == 422


def test_installed_models_only_and_generation(monkeypatch):
    entries = [MODEL, None, {}, MODEL | {"name": "model:cloud"}, MODEL | {"name": "tiny", "size": 0},
               MODEL | {"name": "renamed", "remote_host": "https://example.org"},
               MODEL | {"name": "alias", "remote_model": "remote"}, MODEL | {"name": "empty", "details": {}}]
    prompts = []
    async def mock(path, payload=None):
        if path == "/api/tags":
            return {"models": entries}
        assert path == "/api/generate"
        prompts.append(payload)
        return {"done": True, "response": " 993 hPa "}
    monkeypatch.setattr(sky, "_ollama", mock)
    api = client()
    response = api.post("/api/assistant/models")
    assert response.json() == {"models": ["local:latest"]}
    assert response.headers["cache-control"] == "no-store"
    for name in ["not-installed", "model:cloud", "alias", "renamed"]:
        assert api.post("/api/assistant/ask", json=QUESTION | {"model": name}).status_code == 422
    assert prompts == []
    assert api.post("/api/assistant/ask", json=QUESTION).json() == {"answer": "993 hPa"}
    assert len(prompts) == 1 and prompts[0]["stream"] is False
    assert json.loads(prompts[0]["prompt"]) == {"question": "Pressure?", "snapshot": "993 hPa"}


@pytest.mark.parametrize("data", [{"done": False}, {"done": True, "response": ""},
                                  {"done": True, "response": "Unfinished", "done_reason": "length"}])
def test_incomplete_answers_report_unavailable(monkeypatch, data):
    async def mock(path, payload=None):
        return {"models": [MODEL]} if path.endswith("tags") else data
    monkeypatch.setattr(sky, "_ollama", mock)
    assert client().post("/api/assistant/ask", json=QUESTION).status_code == 502


def test_local_transport_only(monkeypatch):
    requests = []
    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"location": "https://example.org"})
    original = httpx.AsyncClient
    def adapter(**options):
        assert not options["follow_redirects"] and not options["trust_env"]
        return original(**options, transport=httpx.MockTransport(respond))
    monkeypatch.setattr(sky.httpx, "AsyncClient", adapter)
    assert client().post("/api/assistant/models").status_code == 503
    assert requests == ["http://127.0.0.1:11434/api/tags"]


def test_cache_uses_only_named_cycle_and_valid_grid(tmp_path, monkeypatch):
    import numpy as np

    monkeypatch.setattr(sky.gfs, "GFS_CACHE_DIR", tmp_path)
    grid = np.ones((721, 1440), dtype=np.float32)
    for h, cycle in ((6, 0), (12, 6), (18, 0)):
        np.savez_compressed(tmp_path / f"gfs_20261231_00z_f{h:03d}.npz",
                            cycle_ymd="20261231", cycle_hour=cycle, fhr=h, fetched_at="",
                            prmsl=grid * 990, tmp2m=grid * 10 if h != 18 else grid[:3],
                            u10=grid * 3, v10=grid * 4)
    query = dict(cycle_utc="2026-12-31T00:00:00Z", lat=30, lon=-50)
    api = client()
    path = "/api/assistant/cached-gfs"
    assert api.post(path, json=query | {"lat": 95}).status_code == 422
    assert api.post(path, json=query | {"cycle_utc": "2026-12-31T01:00:00Z"}).status_code == 422
    assert api.post(path, json=query).json()["points"] == [
        dict(fhr=6, valid_time="2026-12-31T06:00:00+00:00", temp_c=10, wind_kt=5, pressure_hpa=990)
    ]
