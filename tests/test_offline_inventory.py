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
