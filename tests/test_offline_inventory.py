"""Offline inventory and staging with isolated caches and no provider traffic."""
import asyncio

import numpy as np
import pytest

from backend.providers import offline_geo as geo


@pytest.fixture(autouse=True)
def isolated_caches(tmp_path, monkeypatch):
    monkeypatch.setattr(geo.gfs_global, "GFS_CACHE_DIR", tmp_path / "gfs")
    monkeypatch.setattr(geo.hrrr_conus, "HRRR_CACHE_DIR", tmp_path / "hrrr")
    monkeypatch.setattr(geo, "HF_RX_STORE_PATH", tmp_path / "inbox.json")
    monkeypatch.setattr(geo, "WINLINK_CACHE_DIR", tmp_path / "winlink")
    geo.gfs_global.GFS_CACHE_DIR.mkdir()
    geo.hrrr_conus.HRRR_CACHE_DIR.mkdir()


def frame(model, hour, *, date="20261231", cycle=6, header_hour=None):
    path = model._cycle_cache_path(date, cycle, hour)
    np.savez_compressed(
        path, cycle_ymd=date, cycle_hour=cycle, fhr=hour if header_hour is None else header_hour,
        prmsl=[1000], tmp2m=[290], u10=[0], v10=[0], fetched_at="2026-12-31T06:00Z",
    )
    return {"fhr": hour}


def test_inventory_separates_model_runs_and_counts_only_target_hours():
    gfs, hrrr = geo.gfs_global, geo.hrrr_conus
    frame(gfs, 0)
    frame(gfs, 6)
    frame(gfs, 24, date="20261230", cycle=18)
    frame(gfs, 48, cycle=12, header_hour=36)
    gfs._cycle_cache_path("20261231", 18, 0).write_bytes(b"interrupted")
    frame(hrrr, 6, cycle=7)
    frame(hrrr, 0, cycle=8)
    frame(hrrr, 12, cycle=8)
    ready = geo.get_offline_readiness()
    assert ready["gfs_cycle_utc"] == "2026-12-31T06:00:00Z"
    assert ready["hrrr_cycle_utc"] == "2026-12-31T08:00:00Z"
    assert ready["gfs_cached_fhrs"] == [0, 6]
    assert ready["hrrr_cached_fhrs"] == [0, 12]
    assert ready["ready_score_pct"] == 25  # 2/8 GFS and 1/2 targeted HRRR


@pytest.mark.parametrize("scenario,status,gfs_failed,hrrr_failed", [
    ("complete", "ok", [], []),
    ("outside", "ok", [], []),
    ("regional_failure", "partial", [], [0, 6]),
    ("mixed_runs", "partial", [6], [6]),
    ("memory_only", "partial", [0, 6], []),
    ("no_gfs", "partial", [0, 6], []),
    ("all_failed", "failed", [0, 6], [0, 6]),
])
def test_staging_reports_only_persisted_requested_hours(monkeypatch, scenario, status, gfs_failed, hrrr_failed):
    async def gfs(client, fhr):
        if scenario in ("no_gfs", "all_failed"):
            return None
        if scenario == "memory_only":
            return {"fhr": fhr}
        return frame(geo.gfs_global, fhr, cycle=0 if scenario == "mixed_runs" and fhr else 6)

    async def hrrr(client, fhr):
        if scenario == "outside":
            pytest.fail("Unexpected regional request")
        if scenario in ("regional_failure", "all_failed"):
            if fhr:
                raise TimeoutError
            return None
        return frame(geo.hrrr_conus, fhr, cycle=5 if scenario == "mixed_runs" and fhr else 6)

    monkeypatch.setattr(geo.gfs_global, "ensure_global_gfs", gfs)
    monkeypatch.setattr(geo.hrrr_conus, "ensure_hrrr_conus", hrrr)
    loc = (51, 0) if scenario == "outside" else (40, -80)
    result = asyncio.run(geo.prestage_for_offgrid(*loc, fhrs=(0, 6, 6)))
    assert result["status"] == status
    assert result["gfs_failed"] == gfs_failed
    assert result["hrrr_failed"] == hrrr_failed
    assert result["gfs_ok"] == sorted({0, 6} - set(gfs_failed))
    assert result["hrrr_ok"] == ([] if scenario == "outside" else sorted({0, 6} - set(hrrr_failed)))
    if scenario == "all_failed":
        assert result["readiness"]["gfs_cycle_utc"] is None
        assert result["readiness"]["hrrr_cycle_utc"] is None

RUN = "2026-12-31T06:00:00Z"


def test_retry_only_requested_gaps_and_verify_on_disk(monkeypatch):
    model = geo.gfs_global
    frame(model, 0)
    frame(model, 6, cycle=0)
    model._cycle_cache_path("20261231", 6, 6).write_bytes(b"interrupted")
    calls = []

    async def fetch(client, *, fhr, stage_cycle):
        calls.append((stage_cycle, fhr))
        if fhr == 12:
            raise TimeoutError
        if fhr == 18:
            return {"fhr": fhr}  # RAM only
        return frame(model, fhr)

    monkeypatch.setattr(model, "ensure_global_gfs", fetch)
    result = asyncio.run(geo.retry_missing_hours(None, "gfs", RUN, [0, 6, 6, 12, 18]))
    assert calls == [(("20261231", 6), hour) for hour in (6, 12, 18)]
    assert result["status"] == "partial"
    assert result["ok"] == [6]
    assert result["failed"] == [12, 18]
    assert result["readiness"]["gfs_runs"] == [
        {"cycle_utc": RUN, "cached_fhrs": [0, 6]},
        {"cycle_utc": "2026-12-31T00:00:00Z", "cached_fhrs": [6]},
    ]


def test_retry_endpoint_does_not_fetch_after_inventory_changed_or_empty_selection(monkeypatch):
    from fastapi.testclient import TestClient
    from backend.main import app

    async def unexpected(*args, **kwargs):
        pytest.fail("No request should reach a provider")

    monkeypatch.setattr(geo.gfs_global, "ensure_global_gfs", unexpected)
    monkeypatch.setattr(geo.hrrr_conus, "ensure_hrrr_conus", unexpected)
    frame(geo.gfs_global, 0)
    frame(geo.hrrr_conus, 0)
    client = TestClient(app)
    endpoint = "/api/offline/retry"
    body = {"model": "gfs", "cycle_utc": RUN, "fhrs": [0]}
    assert client.post(endpoint, json=body).json()["status"] == "noop"
    assert client.post(endpoint, json={**body, "fhrs": []}).status_code == 422
    assert client.post(endpoint, json={**body, "model": "hrrr", "fhrs": [12]}).status_code == 422
    assert client.post(endpoint, json={**body, "fhrs": [1]}).status_code == 422
    frame(geo.gfs_global, 6, cycle=12)
    res = client.post(endpoint, json={**body, "fhrs": [6]}).json()
    assert res["status"] == "changed"
    assert res["readiness"]["gfs_cached_fhrs"] == [6]
    assert client.post(endpoint, json={**body, "cycle_utc": None}).json()["status"] == "changed"


def test_empty_model_discovery_once_and_newer_run_during_retry(monkeypatch):
    calls = []

    async def discover(client):
        calls.append("discover")
        return "20261231", 6

    async def fetch(client, *, fhr, stage_cycle):
        calls.append((fhr, stage_cycle))
        if fhr == 0:
            return frame(geo.hrrr_conus, fhr)
        return frame(geo.hrrr_conus, fhr, cycle=7)

    monkeypatch.setattr(geo.hrrr_conus, "_ensure_active_cycle", discover)
    monkeypatch.setattr(geo.hrrr_conus, "ensure_hrrr_conus", fetch)
    result = asyncio.run(geo.retry_missing_hours(None, "hrrr", None, [0, 6]))
    assert calls == ["discover", (0, ("20261231", 6)), (6, ("20261231", 6))]
    assert result["cycle_utc"] == RUN
    assert result["ok"] == [0]
    assert result["failed"] == [6]
    assert result["readiness"]["hrrr_cached_fhrs"] == [6]


@pytest.mark.parametrize("name", ["gfs", "hrrr"])
def test_provider_retry_skips_discovery_and_fallback_and_preserves_ram(monkeypatch, name):
    import httpx

    model = geo.gfs_global if name == "gfs" else geo.hrrr_conus
    frame(model, 0)
    frame(model, 6, cycle=0)
    monkeypatch.setattr(model, "eccodes", object())
    state = {6: {"cycle_id": "another run", "fhr": 6}}
    monkeypatch.setattr(model, "_" + name.upper() + "_STATES", state)
    calls = []

    def unavailable(request):
        calls.append(request.url.path)
        return httpx.Response(404)

    async def retry():
        async with httpx.AsyncClient(transport=httpx.MockTransport(unavailable)) as client:
            return await geo.retry_missing_hours(client, name, RUN, [6])

    result = asyncio.run(retry())
    assert result["status"] == "failed"
    assert result["failed"] == [6]
    assert len(calls) == 1
    assert calls[0].endswith("gfs.t06z.pgrb2.0p25.f006.idx" if name == "gfs" else "hrrr.t06z.wrfsfcf06.grib2.idx")
    assert state[6]["cycle_id"] == "another run"


def test_retry_reuses_exact_ram_frame_after_interrupted_write(monkeypatch):
    import httpx

    model = geo.gfs_global
    frame(model, 0)
    state = {
        "cycle_id": "20261231_06z_f006", "cycle_ymd": "20261231", "cycle_hour": 6, "fhr": 6,
        "prmsl": [1000], "tmp2m": [290], "u10": [0], "v10": [0], "fetched_at": RUN,
    }
    monkeypatch.setattr(model, "eccodes", object())
    monkeypatch.setattr(model, "_GFS_STATES", {6: state})

    async def retry():
        transport = httpx.MockTransport(lambda request: pytest.fail("No network needed"))
        async with httpx.AsyncClient(transport=transport) as client:
            return await geo.retry_missing_hours(client, "gfs", RUN, [6])

    result = asyncio.run(retry())
    assert result["status"] == "ok"
    assert result["ok"] == [6]
    assert result["readiness"]["gfs_cached_fhrs"] == [0, 6]


def test_cache_capacity_preserves_last_complete_run_during_partial_download():
    from backend.providers.forecast_cache import trim_cache

    model = geo.gfs_global
    for hour in model.AVAILABLE_FHRS:
        frame(model, hour, cycle=0)
    for hour in (0, 6, 12, 18):
        frame(model, hour, cycle=6)
    for hour in model.AVAILABLE_FHRS[:-1]:
        frame(model, hour, cycle=12)
    trim_cache(model.GFS_CACHE_DIR, "gfs", model.AVAILABLE_FHRS, model._MAX_CACHE_FILES)
    runs = geo.get_offline_readiness()["gfs_runs"]
    assert runs[0]["cached_fhrs"] == list(model.AVAILABLE_FHRS[:-1])
    assert runs[-1]["cached_fhrs"] == list(model.AVAILABLE_FHRS)
    assert len(list(model.GFS_CACHE_DIR.glob("*.npz"))) == model._MAX_CACHE_FILES
