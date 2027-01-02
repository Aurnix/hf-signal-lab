"""Map model selection, grid reuse and stable derived fronts (no network)."""
import asyncio
import json
from datetime import datetime, timezone

import httpx
import numpy as np

from backend.providers import hrrr_conus as hr, rrfs_conus as rr, synoptic as syn


def fields():
    shape = (hr.GRID_NY, hr.GRID_NX)
    return {
        "tmp2m": np.broadcast_to(np.arange(hr.GRID_NX, dtype="f") * 0.05, shape),
        "prmsl": np.full(shape, 1013, dtype="f"),
        "u10": np.full(shape, 8, dtype="f"),
        "v10": np.full(shape, 0, dtype="f"),
    }


def test_current_analysis_survives_restart_without_even_an_index_request(monkeypatch, tmp_path):
    now = datetime.now(timezone.utc)
    ymd = now.strftime("%Y%m%d")
    requests = []

    def offline(request):
        requests.append(request.url)
        return httpx.Response(503)

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(offline)) as client:
            for provider, name, step in [(hr, "HRRR", 1), (syn.gfs_global, "GFS", 6)]:
                hour = now.hour - now.hour % step
                for key, value in {
                    f"{name}_CACHE_DIR": tmp_path, f"_{name}_STATES": {},
                    "_ACTIVE_CYCLE": None, "_LAST_CYCLE_CHECK": 0.0, "_DISCOVERY_LOCK": None,
                    "_ANALYSIS_INDEX": None, "eccodes": object(),
                }.items():
                    monkeypatch.setattr(provider, key, value)
                path = provider._cycle_cache_path(ymd, hour)
                path.touch()
                grid = {"cycle_id": path.stem.split("_", 1)[1]}
                monkeypatch.setattr(provider, "_load_npz", lambda p: grid if p == path else None)
                load = hr.ensure_hrrr_conus if provider is hr else provider.ensure_global_gfs
                assert await load(client) is grid
                assert await load(client) is grid
        assert not requests

    asyncio.run(check())


def test_rrfs_reuses_concurrent_download_ram_and_disk(monkeypatch, tmp_path):
    monkeypatch.setattr(rr, "RRFS_CACHE_DIR", tmp_path)
    monkeypatch.setattr(rr, "_GRIDS", {})
    monkeypatch.setattr(rr, "_RECHECK", {})
    monkeypatch.setattr(rr, "_LOCKS", {})
    monkeypatch.setattr(hr, "eccodes", object())
    monkeypatch.setattr(hr, "_decode_hrrr_fields", lambda raw: fields())
    calls = []
    idx = """1:0:d=2027010203:MSLET:mean sea level:anl:
2:4:d=2027010203:TMP:2 m above ground:anl:
3:8:d=2027010203:UGRD:10 m above ground:anl:
4:12:d=2027010203:VGRD:10 m above ground:anl:
5:16:d=2027010203:HGT:surface:anl:"""

    def fetch(req):
        calls.append(req.headers.get("range"))
        if req.url.path.endswith(".idx"):
            assert ".2dfld.3km.f006.conus.grib2.idx" in req.url.path
            return httpx.Response(200, text=idx)
        return httpx.Response(206, content=b"GRIB")

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(fetch)) as client:
            one, two = await asyncio.gather(*(rr.ensure_rrfs_conus(client, 6) for _ in range(2)))
            assert one is two and one["fhr"] == 6
            assert rr.get_cached_fhrs(one) == [6]
            assert await rr.ensure_rrfs_conus(client, 6) is one
            rr._GRIDS.clear()
            rr._RECHECK.clear()
            restored = await rr.ensure_rrfs_conus(client, 6)
            assert restored["cycle_id"] == one["cycle_id"]
            assert await rr.get_cached_rrfs(0) is None
            assert await rr.ensure_rrfs_conus(client, 24) is None
            assert calls[0] is None and len(calls) == 5
            assert set(calls[1:]) == {"bytes=0-3", "bytes=4-7", "bytes=8-11", "bytes=12-15"}

    asyncio.run(check())


def test_isobar_levels_stay_on_even_millibars_at_every_scale():
    # A uniform gradient crosses four even pressure levels at both scales.
    pressure = [[1001.5, 1003.5, 1005.5, 1007.5, 1009.5] for _ in range(5)]
    for spacing in (10.0, 2.0, 0.05):
        axis = [i * spacing for i in range(5)]
        contours = syn.build_isobars(axis, axis, pressure, 1001.5, 1009.5)
        assert [c["hpa"] for c in contours] == [1002, 1004, 1006, 1008]
        assert all(c["lines"] for c in contours)
    assert syn.build_isobars(axis, axis, [[1011.0] * 5] * 5, 1011.0, 1011.0) == []


def test_grid_only_model_choice_and_fallback(monkeypatch):
    calls = []
    data = fields()
    data["prmsl"][:, :100] = np.nan
    data.update(cycle_id="20270102_03z_f00", cycle_ymd="20270102", cycle_hour=3,
                cycle_label="2027-01-02 03Z", cycle_short="03Z", valid_time="2027-01-02T03:00:00Z",
                fetched_at="2027-01-02T04:30:00Z", fhr=0)

    async def rrfs(client, fhr):
        calls.append("rrfs")
        return data

    async def hrrr(client, fhr):
        calls.append("hrrr")
        return data

    async def cached(fhr):
        return data

    async def missing(fhr):
        return None

    async def gfs(client, fhr):
        calls.append("gfs")
        return data

    async def global_slice(state, **kw):
        assert kw["overlays"] is not None
        return {"model": "gfs"}

    monkeypatch.setattr(rr, "ensure_rrfs_conus", rrfs)
    monkeypatch.setattr(hr, "ensure_hrrr_conus", hrrr)
    monkeypatch.setattr(hr, "get_cached_hrrr", missing)
    monkeypatch.setattr(hr, "trigger_hrrr_warmup", lambda *args: False)
    monkeypatch.setattr(rr, "get_cached_rrfs", cached)
    monkeypatch.setattr(syn.gfs_global, "ensure_global_gfs", gfs)
    monkeypatch.setattr(syn, "_build_from_gfs_global", global_slice)

    async def check():
        async with httpx.AsyncClient() as client:
            async def view(model, zoom=4, bounds=(25, 50, -129, -65), fhr=0):
                return await syn.get_synoptic_viewport(
                    *bounds, zoom=zoom, model=model, client=client, fhr=fhr, grid_only=True,
                )
            for model in ("rrfs", "hrrr"):
                result = await view(model)
                assert result["model"] == model
                assert result["isobar_step_hpa"] == 2
                assert result["qth_forecast"]["source"].startswith(model.upper())
                assert result["wind_barbs"] and "gfs_cycle" not in result
                json.dumps(result, allow_nan=False)
            small = (38, 42, -80, -75)
            assert (await view("auto", 9, small))["model"] == "rrfs"
            assert (await view("gfs", 9, small))["model"] == "gfs"
            assert (await view("auto"))["model"] == "gfs"
            assert (await view("rrfs", 9, small, 24))["model"] == "gfs"
            assert (await view("hrrr", 9, (48, 52, 1, 5)))["model"] == "gfs"
            assert calls == ["rrfs", "hrrr", "gfs", "gfs", "gfs", "gfs"]

    asyncio.run(check())


def test_zoom_only_filters_fixed_front_lines(monkeypatch):
    state = fields()
    wide = syn._model_fronts(state, True, 23, 52, -128, -65)
    assert wide
    def no_rebuild(*args):
        raise AssertionError("zoom recomputed the same sector")
    monkeypatch.setattr(syn, "_derive_baroclinic_fronts", no_rebuild)
    for line in wide:
        x, y = line["coordinates"][1]
        local = syn._model_fronts(state, True, y - .2, y + .2, x - .2, x + .2)
        assert line in local
        assert all(f in wide for f in local)
