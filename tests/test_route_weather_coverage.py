"""Forecast validity, coverage and wind projections on offline synthetic grids."""
import asyncio
from datetime import datetime, timedelta, timezone

import httpx
import numpy as np
import pytest

from backend.providers import gfs_global as gfs, route_weather as route


RUN = datetime(2026, 12, 31, 18, tzinfo=timezone.utc)
CYCLE = ("20261231", 18)
SHORT = [{"lat": 0, "lon": 0}, {"lat": 0.1, "lon": 0}]
CORNER = [{"lat": 0, "lon": 0}, {"lat": 1, "lon": 0}, {"lat": 1, "lon": 1}]


def grid(h, wind=8):
    def field(value):
        return np.broadcast_to(np.float32(value), (721, 1440))

    return dict(cycle_ymd=CYCLE[0], cycle_hour=CYCLE[1], fhr=h,
                valid_time=(RUN + timedelta(hours=h)).isoformat(), fetched_at=RUN.isoformat(),
                prmsl=field(1012), tmp2m=field(20), u10=field(0), v10=field(-wind))


@pytest.fixture
def model(monkeypatch, tmp_path):
    calls, states = [], {}

    async def discover(client):
        return CYCLE

    async def load(client, *, fhr, stage_cycle):
        calls.append((fhr, stage_cycle))
        return states[fhr] if fhr in states else grid(fhr)

    monkeypatch.setattr(gfs, "GFS_CACHE_DIR", tmp_path)
    monkeypatch.setattr(gfs, "_ensure_active_cycle", discover)
    monkeypatch.setattr(gfs, "is_grib_decoder_available", lambda: True)
    monkeypatch.setattr(gfs, "ensure_global_gfs", load)
    return calls, states


def compute(points=SHORT, speed=10, departure=RUN):
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(503))) as client:
            return await route.compute_route_weather(points, speed, departure, client)
    return asyncio.run(run())


def test_departure_uses_actual_cycle_and_utc_across_midnight(model):
    calls, states = model
    states[24] = grid(24, 44)
    now = compute()
    later = compute(departure="2027-01-01T13:00:00-05:00")
    assert now["summary"]["max_wind_kt"] == 8
    assert later["summary"]["max_wind_kt"] == 44
    assert later["used_fhrs"] == [24]
    assert calls == [(0, CYCLE), (24, CYCLE)]
    assert later["summary"]["coverage_start_utc"] == RUN.isoformat()
    assert later["summary"]["coverage_end_utc"] == (RUN + timedelta(hours=72)).isoformat()
    assert later["points"][0]["forecast_utc"] == "2027-01-01T18:00:00+00:00"
    assert later["points"][-1]["eta_utc"] != later["points"][-1]["forecast_utc"]
    assert "Warning" not in later["summary"]["hazard_summary"]


def test_default_departure_accounts_for_run_age(model, monkeypatch):
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return RUN + timedelta(hours=5)
    monkeypatch.setattr(route, "datetime", Clock)
    assert compute(departure=None)["used_fhrs"] == [6]


@pytest.mark.parametrize("offset, expected", [(-1, "Departure"), (73, "Departure"), (72, "Leg 1")])
def test_outside_run_has_no_rating_and_no_grid_download(model, offset, expected):
    with pytest.raises(ValueError, match=f"No wind rating.*{expected}.*UTC"):
        compute(departure=RUN + timedelta(hours=offset))
    assert not model[0]


def test_trip_beyond_horizon_identifies_first_uncovered_leg(model):
    with pytest.raises(ValueError, match="No wind rating.*Leg 2.*2027-01-03 18:00 UTC"):
        compute(CORNER, speed=1)
    assert not model[0]


def test_exact_horizon_and_midpoint_tie(model):
    duration = route.haversine_nm(0, 0, 0.1, 0) / 10
    departure = RUN + timedelta(hours=72) - timedelta(hours=duration)
    result = compute(departure=departure)
    assert result["summary"]["arrival_utc"] == result["summary"]["coverage_end_utc"]
    assert result["used_fhrs"] == [72]
    assert compute(departure=RUN + timedelta(hours=3))["used_fhrs"] == [0, 6]


def test_route_api_explains_coverage_and_never_returns_partial_verdict(model):
    from backend import main

    async def run():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as c:
            payload = {"waypoints": CORNER, "speed_kt": 10, "departure_utc": RUN.isoformat()}
            result = await c.post("/api/route/weather", json=payload)
            assert result.status_code == 200 and result.json()["used_fhrs"] == [0, 6, 12]
            model[1][6] = None
            missing = await c.post("/api/route/weather", json=payload)
            assert missing.status_code == 503 and "Legs 1, 2" in missing.json()["detail"]
            assert "summary" not in missing.json()
            outside = await c.post("/api/route/weather", json={**payload, "speed_kt": 1})
            assert outside.status_code == 400 and "Leg 2" in outside.json()["detail"]
            assert "summary" not in outside.json()
    asyncio.run(run())


@pytest.mark.parametrize("problem", ["absent", "cycle", "hour", "timestamp", "shape", "nan"])
def test_missing_and_inconsistent_leads_never_receive_a_rating(model, problem):
    _, states = model
    states[6] = {
        "absent": None, "cycle": dict(grid(6), cycle_hour=12), "hour": dict(grid(6), fhr=0),
        "timestamp": dict(grid(6), valid_time=RUN.isoformat()), "shape": dict(grid(6), u10=np.zeros((2, 2))),
        "nan": grid(6, float("nan")),
    }[problem]
    with pytest.raises(RuntimeError, match="No wind rating"):
        compute(CORNER)


def test_slow_short_leg_samples_intermediate_weather_once_per_hour(model):
    calls, states = model
    states[12] = grid(12, 44)
    result = compute(CORNER[:2], speed=1)
    assert result["summary"]["max_wind_kt"] == 44
    assert result["used_fhrs"] == list(gfs.AVAILABLE_FHRS)
    assert sorted(calls) == [(h, CYCLE) for h in gfs.AVAILABLE_FHRS]


def test_corner_reprojects_shared_waypoint_for_outbound_leg(model):
    result = compute(CORNER)
    assert result["summary"]["avg_headwind_kt"] == 4
    assert result["points"][-1]["course_deg"] == 90


def test_offline_npz_requires_the_right_lead_from_one_run(model, monkeypatch):
    monkeypatch.setattr(gfs, "is_grib_decoder_available", lambda: False)
    gfs._save_npz_atomic(gfs._cycle_cache_path(*CYCLE, 6), grid(6))
    assert compute(departure=RUN + timedelta(hours=6))["offline_fallback"]
    with pytest.raises(RuntimeError, match="Leg 1.*2026-12-31 18:00"):
        compute()
    assert not model[0]
