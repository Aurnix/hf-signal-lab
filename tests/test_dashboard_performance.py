"""Deterministic checks for progressive responses and model loading. No live feeds."""
import asyncio
import json
import time
from types import SimpleNamespace

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from backend import main
from backend.providers import gfs_global as gfs, hrrr_conus as hrrr, synoptic


HOME = {"id": "home", "lat": 40.0, "lon": -77.0}
CFG = {"locations": [HOME]}


@pytest.fixture
def feeds(monkeypatch):
    calls = []

    def fixture(name, data):
        async def read(*args, **kwargs):
            calls.append(name)
            return data
        monkeypatch.setattr(main, name, read)

    fixture("get_station_weather", {"current": {"temp_c": 0}})
    fixture("get_space_weather", {"kp": 2})
    fixture("get_marine_conditions", {"available": False})
    fixture("get_synoptic_map", {"bounds": {}})
    fixture("get_ndbc_buoys_in_bounds", [])
    monkeypatch.setattr(main, "load_config", lambda: CFG)
    monkeypatch.setattr(main, "get_offline_readiness", lambda: {})
    monkeypatch.setattr(main, "get_rx_map_pins", lambda: [])
    monkeypatch.setattr(main, "list_rx_packets", lambda: [])
    monkeypatch.setattr(main, "build_wx_bundle", lambda w, s, grid, marine: {"grid": grid is not None})
    monkeypatch.setattr(main, "generate_wx_bulletins", lambda w, s: [])
    return calls


def test_warm_single_record_and_ordinary_dashboard_match(feeds):
    client = TestClient(main.app)
    plain = client.get("/api/dashboard").json()
    response = client.get("/api/dashboard?progressive=true")
    assert response.headers["content-type"].startswith("application/x-ndjson")
    streamed = json.loads(response.content)["dashboard"]
    for data in (plain, streamed):
        data.pop("system")
    assert plain == streamed
    assert client.get("/api/dashboard?progressive=true&location_id=unknown").status_code == 404


@pytest.mark.parametrize("cancel", [True, False])
def test_slow_map_does_not_gate_weather_or_duplicate_requests(monkeypatch, feeds, cancel):
    async def run():
        release, finished = asyncio.Event(), asyncio.Event()

        async def grid(**kwargs):
            try:
                await release.wait()
                return {"bounds": {}}
            finally:
                finished.set()

        monkeypatch.setattr(main, "get_synoptic_map", grid)
        req = SimpleNamespace(app=main.app)
        stream = main._dashboard_stream(req, CFG, HOME, True, time.perf_counter())
        first = json.loads(await asyncio.wait_for(anext(stream), 3))
        assert first["station"]["weather"]["current"]["temp_c"] == 0
        assert not finished.is_set() and "dashboard" not in first
        if not cancel:
            release.set()
            last = json.loads(await anext(stream))["dashboard"]
            assert last["wx_bundle"]["grid"] and "weather" not in last
        await stream.aclose()
        assert finished.is_set()
        assert feeds.count("get_station_weather") == 1

    asyncio.run(run())


def test_regional_overlays_start_with_grid(monkeypatch):
    async def run():
        radar, airport = asyncio.Event(), asyncio.Event()

        async def grid(client):
            await radar.wait()
            await airport.wait()
            return {"cycle": "example"}

        async def manifest(client):
            radar.set()
            return {"example": True}

        async def metars(*args, **kwargs):
            airport.set()
            return [{"icao": "TEST"}]

        async def build(state, **kwargs):
            return kwargs["overlays"]

        monkeypatch.setattr(synoptic, "USE_GLOBAL_GFS", True)
        monkeypatch.setattr(gfs, "ensure_global_gfs", grid)
        monkeypatch.setattr(synoptic, "fetch_rainviewer_manifest", manifest)
        monkeypatch.setattr(synoptic, "fetch_bbox_metars", metars)
        monkeypatch.setattr(synoptic, "_build_from_gfs_global", build)
        result = await asyncio.wait_for(synoptic.get_synoptic_map(40, -77, client=object()), 2)
        assert result == ({"example": True}, [{"icao": "TEST"}])

    asyncio.run(run())


def test_analysis_reuses_only_the_discovered_index(tmp_path, monkeypatch):
    urls = []
    index = "\n".join(f"{i}:{100*i}:forecast{token}anl" for i, token in enumerate(gfs.TARGET_FIELDS))

    def transport(request):
        if request.url.path.endswith(".idx"):
            urls.append(request.url.path)
            return httpx.Response(200, text=index)
        return httpx.Response(206, content=b"field")

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(transport)) as client:
            assert await gfs.ensure_global_gfs(client) is not None
            assert await gfs.ensure_global_gfs(client, fhr=6) is not None

    for name, value in {"GFS_CACHE_DIR": tmp_path, "_GFS_STATES": {}, "_ACTIVE_CYCLE": None,
                        "_GFS_LOCKS": {}, "_DISCOVERY_LOCK": None, "_LAST_CYCLE_CHECK": 0,
                        "_ANALYSIS_INDEX": None, "eccodes": object()}.items():
        monkeypatch.setattr(gfs, name, value)
    monkeypatch.setattr(gfs, "_decode_grib2_message", lambda b: np.zeros((2, 2), np.float32))
    asyncio.run(run())
    assert [path[-8:] for path in urls] == ["f000.idx", "f006.idx"]


def test_regional_disk_read_cannot_overwrite_newer_model(monkeypatch):
    states = {}
    monkeypatch.setattr(hrrr, "_HRRR_STATES", states)
    monkeypatch.setattr(hrrr, "eccodes", object())

    async def run():
        loop = asyncio.get_running_loop()
        def read(hour, cycle):
            loop.call_soon_threadsafe(states.update, {hour: {"cycle": "new"}})
            return {"cycle": "old"}
        monkeypatch.setattr(hrrr, "_read_cached_hrrr", read)
        assert await hrrr.get_cached_hrrr(0) == {"cycle": "new"}

    asyncio.run(run())
