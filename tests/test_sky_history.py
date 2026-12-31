import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.providers import sky_history as history


NOW = 1_798_706_100
ROW = dict(icaoId="KUNV", obsTime=NOW-300, lat=40.85, lon=-77.84,
           temp=0, wspd=0, slp=None, reportTime="2026-12-31T08:35:00Z")


def test_observations_are_utc_bounded_and_do_not_impute_stale_or_missing_values():
    sources = [ROW, dict(ROW, obsTime=NOW+1), dict(ROW, obsTime=NOW-25*3600-1),
               dict(ROW, obsTime=NOW-600, lat=100), dict(ROW, icaoId="KJST"),
               dict(ROW, obsTime=NOW-20, temp="nan", wspd=None, slp=0),
               dict(ROW, obsTime=None, reportTime=None, receiptTime=ROW["reportTime"]),
               dict(ROW, obsTime=NOW-30, temp=-4, wspd=None, slp=1012.4)]
    out = history.observations(sources, {"KUNV"}, NOW)
    assert [r["time"] for r in out] == [NOW - 300, NOW - 30]
    assert out[0]["wind_kt"] == out[0]["temp_c"] == 0
    assert out[0]["slp_hpa"] is None and out[1]["wind_kt"] is None
    assert history.observations([dict(ROW, obsTime=None)], {"KUNV"}, NOW)[0]["time"] == NOW


def test_route_caps_station_count_and_caches_a_single_batch(monkeypatch):
    app = FastAPI()
    app.include_router(history.router)
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json=[ROW])

    monkeypatch.setattr(history, "_recent", history.OrderedDict())
    monkeypatch.setattr(history.time, "time", lambda: NOW)
    app.state.http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    with TestClient(app) as client:
        for ids in ("KUNV,KJST", "KJST,KUNV"):
            response = client.get("/api/history/metar", params={"ids": ids})
            assert response.json()["reports"][0]["time"] == NOW-300
        for ids in ("", "ZZ", "KXYZ,KJST,KUNV,KMDT,KBOS,KLAX", "KUNV,*"):
            assert client.get("/api/history/metar", params={"ids": ids}).status_code == 422
    assert len(calls) == 1
    assert calls[0].url.params["hours"] == "25"
