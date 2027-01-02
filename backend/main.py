"""FastAPI backend for Aurnix Skywave — Weather Station & Comms Terminal."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import os
import re
import time
from pathlib import Path
from typing import Any, Literal

import httpx
import psutil
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .providers.config_store import (
    add_location,
    get_active_location,
    load_config,
    valid_units,
    remove_location,
    save_config,
)
from .providers.geocoding import find_nearest_metar_station, search_locations
from .providers.gfs_global import ensure_global_gfs, get_gfs_status
from .providers.hf_rx_store import (
    build_dashboard_from_rx_packet,
    clear_rx_packets,
    delete_rx_packet,
    get_rx_map_pins,
    get_rx_packet,
    ingest_wx_packet,
    list_rx_packets,
)
from .providers.hrrr_conus import ensure_hrrr_conus, get_hrrr_status
from .providers.marine import get_marine_conditions, get_ndbc_buoys_in_bounds
from .providers.mrms import RadarCache
from .providers.offline_geo import (
    get_graticule_geojson,
    get_offline_coastlines_geojson,
    get_offline_readiness,
    prestage_for_offgrid,
    retry_missing_hours,
)
from .providers.pws import (
    clear_latest_pws,
    get_latest_pws,
    ingest_ecowitt_payload,
    poll_pws,
    station_health,
)
from .providers.route_weather import ROUTE_PRESETS, compute_route_weather
from .providers.space_weather import get_space_weather
from .providers.stations import COMMS_CONTACTS, HF_WEATHER_STATIONS
from .providers.synoptic import (
    fetch_bbox_metars, fetch_rainviewer_manifest, get_synoptic_map, get_synoptic_viewport, viewport_density,
)
from .providers.themes import get_theme, list_themes, save_user_theme
from .providers.weather import get_point_sager, get_station_weather
from .providers.winlink_catalog import (
    build_saildocs_query,
    fetch_winlink_product,
    fulfill_grib_request,
    list_winlink_catalog,
)
from .providers.wx_bundle import build_wx_bundle, decode_wx_grid_v2, generate_wx_bulletins
from .providers.fireball import router as fireball_router
from .providers.hf_bench import router as hf_bench_router
from .providers.network import router as network_router
from .providers.rig import router as rig_router
from .providers.sky_assistant import router as assistant_router
from .providers.sky_history import router as history_router

PROJECT_ROOT = Path(__file__).resolve().parents[1]
FRONTEND_DIST = PROJECT_ROOT / "frontend" / "dist"
START_TIME = time.monotonic()
PROC = psutil.Process(os.getpid())
HTTP_HEADERS = {"User-Agent": "Aurnix-Skywave/1.0 (contact: kb3fkj@gmail.com)"}


def _create_http_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        timeout=httpx.Timeout(14.0, connect=6.0),
        limits=httpx.Limits(
            max_connections=64,
            max_keepalive_connections=32,
            keepalive_expiry=60.0,
        ),
        headers=HTTP_HEADERS,
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.http_client = _create_http_client()
    # Non-blocking background warm-up of the NOAA GFS 0.25° global surface grid (~3.7 MB, disk cached)
    warmup_task = asyncio.create_task(ensure_global_gfs(app.state.http_client))
    app.state.mrms = RadarCache()
    radar_task = asyncio.create_task(app.state.mrms.run(app.state.http_client))
    try:
        yield
    finally:
        radar_task.cancel()
        warmup_task.cancel()
        await asyncio.gather(radar_task, warmup_task, return_exceptions=True)
        client = getattr(app.state, "http_client", None)
        app.state.http_client = None
        if client is not None and not client.is_closed:
            await client.aclose()


@asynccontextmanager
async def _use_http_client(request: Request):
    client = getattr(request.app.state, "http_client", None)
    if client is not None and not client.is_closed:
        yield client
        return
    async with _create_http_client() as ephemeral:
        yield ephemeral


app = FastAPI(title="Aurnix Skywave API", version="1.0.0-beta.1", lifespan=lifespan)
app.include_router(fireball_router)
app.include_router(hf_bench_router)
app.include_router(network_router)
app.include_router(rig_router)
app.include_router(assistant_router)
app.include_router(history_router)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class LocationCreate(BaseModel):
    name: str = Field(..., min_length=1)
    lat: float = Field(..., ge=-90.0, le=90.0)
    lon: float = Field(..., ge=-180.0, le=180.0)
    grid: str | None = None
    icao: str | None = None
    timezone: str | None = "auto"
    country_code: str | None = ""
    region: str | None = ""
    make_active: bool = True


class ThemeImport(BaseModel):
    id: str
    theme: dict[str, Any]


class WxBundleDecodeRequest(BaseModel):
    wire_b64: str = Field(..., min_length=8)


class WxBundleIngestRequest(BaseModel):
    wire_b64: str = Field(..., min_length=8)
    from_callsign: str = Field(default="HF-PEER", max_length=24)
    freq_hz: int | None = Field(default=None, ge=100_000, le=500_000_000)
    mode: str = Field(default="IMPORT", max_length=40)
    origin: Literal["import", "local_weather", "simulation"] = "import"
    snr_db: float | None = Field(default=None, ge=-30.0, le=60.0)
    station_name: str | None = None


class SimulatePeerRequest(BaseModel):
    preset: str = Field(default="boston")  # boston | monterey | seattle | honolulu | anchorage | custom
    from_callsign: str | None = None
    station_name: str | None = None
    lat: float | None = Field(default=None, ge=-85.0, le=85.0)
    lon: float | None = Field(default=None, ge=-180.0, le=180.0)
    fhr: int = Field(default=0, ge=0, le=72)


class SaildocsQueryRequest(BaseModel):
    lat_min: float = Field(..., ge=-85.0, le=85.0)
    lat_max: float = Field(..., ge=-85.0, le=85.0)
    lon_min: float = Field(..., ge=-180.0, le=360.0)
    lon_max: float = Field(..., ge=-180.0, le=360.0)
    res_deg: float = Field(default=0.5, ge=0.25, le=2.0)
    hours: list[int] = Field(default_factory=lambda: [0, 12, 24, 48])
    fields: list[str] = Field(default_factory=lambda: ["PRMSL", "WIND", "TMP"])
    fhr: int = Field(default=0, ge=0, le=72)
    from_callsign: str = Field(default="W1AW-10", max_length=24)
    station_name: str | None = None
    ingest: bool = True
    expected_wire_b64: str | None = None


class RouteWaypointIn(BaseModel):
    name: str | None = None
    lat: float = Field(..., ge=-85.0, le=85.0)
    lon: float = Field(..., ge=-180.0, le=180.0)


class RouteWeatherRequest(BaseModel):
    waypoints: list[RouteWaypointIn] = Field(..., min_length=2, max_length=16)
    speed_kt: float = Field(default=8.0, ge=1.0, le=80.0)
    departure_utc: str | None = None


class RetryHoursRequest(BaseModel):
    model: Literal["gfs", "hrrr"]
    cycle_utc: str | None = Field(max_length=20)
    fhrs: list[int] = Field(min_length=1, max_length=8)


class PrestageRequest(BaseModel):
    lat: float | None = Field(default=None, ge=-85.0, le=85.0)
    lon: float | None = Field(default=None, ge=-180.0, le=180.0)
    fhrs: list[int] = Field(default_factory=lambda: [0, 6, 12, 18, 24, 36, 48, 72])


_SIM_PEER_PRESETS: dict[str, dict[str, Any]] = {
    "boston": {"call": "W1AW-10", "name": "Boston / NMF Offshore", "lat": 42.36, "lon": -71.06},
    "monterey": {"call": "NMC-WX", "name": "Pt. Reyes / Monterey Bay", "lat": 36.62, "lon": -121.92},
    "seattle": {"call": "K7SEA-10", "name": "Puget Sound / Strait of Juan de Fuca", "lat": 47.61, "lon": -122.33},
    "honolulu": {"call": "KH6WX-10", "name": "Honolulu / Mid-Pacific", "lat": 21.31, "lon": -157.86},
    "anchorage": {"call": "KL7WX-10", "name": "Gulf of Alaska / Kodiak", "lat": 57.79, "lon": -152.41},
}


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "version": "1.0.0-beta.1",
        "uptime_s": round(time.monotonic() - START_TIME, 1),
        "gfs": get_gfs_status(),
        "hrrr": get_hrrr_status(),
    }


@app.get("/api/gfs/status")
async def gfs_status(request: Request, refresh: bool = Query(default=False)) -> dict[str, Any]:
    if refresh:
        async with _use_http_client(request) as client:
            await ensure_global_gfs(client, force_refresh=True)
    return get_gfs_status()


@app.get("/api/hrrr/status")
async def hrrr_status(
    request: Request,
    refresh: bool = Query(default=False),
    fhr: int = Query(default=0, ge=0, le=18),
) -> dict[str, Any]:
    if refresh:
        async with _use_http_client(request) as client:
            await ensure_hrrr_conus(client, fhr=fhr, force_refresh=True)
    return get_hrrr_status()


@app.post("/api/wx-bundle/decode")
async def wx_bundle_decode(body: WxBundleDecodeRequest) -> dict[str, Any]:
    """Decode & CRC-verify a quantized binary `wx_grid_v2` HF weather broadcast frame."""
    try:
        return decode_wx_grid_v2(body.wire_b64)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/system/metrics")
async def system_metrics() -> dict[str, Any]:
    rss_mb = round(PROC.memory_info().rss / (1024 * 1024), 1)
    cpu_pct = round(psutil.cpu_percent(interval=None), 1)
    return {
        "cpu_pct": cpu_pct,
        "mem_mb": rss_mb,
        "uptime_s": round(time.monotonic() - START_TIME, 1),
    }


@app.get("/api/bootstrap")
async def bootstrap() -> dict[str, Any]:
    cfg = load_config()
    active_loc = get_active_location(cfg)
    themes = list_themes()
    active_theme = get_theme(cfg.get("theme_id", "signal_lab"))
    return {
        "config": cfg,
        "active_location": active_loc,
        "themes": [{k: v for k, v in t.items() if k != "raw"} for t in themes],
        "active_theme": {k: v for k, v in active_theme.items() if k != "raw"},
        "stations": HF_WEATHER_STATIONS,
        "comms_contacts": COMMS_CONTACTS,
        "pws_latest": get_latest_pws(),
    }


@app.get("/api/dashboard", response_model=None)
async def dashboard(
    request: Request,
    location_id: str | None = Query(default=None),
    include_synoptic: bool = Query(default=True),
    hf_rx_id: str | None = Query(default=None),
    progressive: bool = False,
) -> dict[str, Any] | StreamingResponse:
    """Fetch complete live Weather + Marine + Space Weather + Synoptic Map + WX Bundle (or Off-Grid HF-RX)."""
    t0 = time.perf_counter()

    # Explicit Off-Grid HF-RX packet mode
    if hf_rx_id:
        pkt = get_rx_packet(hf_rx_id)
        if pkt is None:
            raise HTTPException(status_code=404, detail="HF-RX packet not found")
        out = build_dashboard_from_rx_packet(pkt)
        if out.get("synoptic") is not None:
            out["synoptic"]["hf_rx_pins"] = get_rx_map_pins()
            out["synoptic"].setdefault("buoy_pins", [])
        out["hf_rx_packets"] = list_rx_packets()
        out["offline_readiness"] = get_offline_readiness()
        out["system"] = {
            "cpu_pct": round(psutil.cpu_percent(interval=None), 1),
            "mem_mb": round(PROC.memory_info().rss / (1024 * 1024), 1),
            "latency_ms": int(round((time.perf_counter() - t0) * 1000)),
        }
        return out

    cfg = load_config()
    if location_id:
        loc = next((x for x in cfg.get("locations", []) if x["id"] == location_id), None)
        if loc is None:
            raise HTTPException(status_code=404, detail="Location not found")
    else:
        loc = get_active_location(cfg)

    if progressive:
        return StreamingResponse(
            _dashboard_stream(request, cfg, loc, include_synoptic, t0),
            media_type="application/x-ndjson", headers={"Cache-Control": "no-store"},
        )
    return await _live_dashboard(request, cfg, loc, include_synoptic, t0)


async def _dashboard_stream(request, cfg, loc, include_synoptic, t0):
    """Send station readings early without fetching any provider twice.

    A fast refresh needs only one record. For slower maps the final record
    supplies the remaining fields, including the complete map-aware WX2.
    """
    def line(data):
        return JSONResponse(data).body + b"\n"

    station = asyncio.get_running_loop().create_future()
    job = asyncio.create_task(_live_dashboard(request, cfg, loc, include_synoptic, t0, station))
    try:
        await asyncio.wait((station, job), return_when=asyncio.FIRST_COMPLETED)
        if not job.done():
            # Coalesce warm responses to avoid rendering twice for a few milliseconds.
            await asyncio.wait((job,), timeout=0.04)
        split = not job.done()
        if split:
            yield line({"station": {"location": loc, "weather": station.result()}})
        result = await job
        if split:
            del result["weather"]
        yield line({"dashboard": result})
    except HTTPException as exc:
        yield line({"error": exc.detail})
    finally:
        # A location change, packet selection or window close can end the stream.
        if not job.done():
            job.cancel()
        await asyncio.gather(job, return_exceptions=True)


async def _live_dashboard(request, cfg, loc, include_synoptic, t0, station=None):
    pws_cfg = cfg.get("pws") or {}
    prefer_pws = bool(pws_cfg.get("prefer_local_surface", True))
    model = cfg.get("forecast_model") or "best_match"
    lat_f = float(loc["lat"])
    lon_f = float(loc["lon"])

    async with _use_http_client(request) as client:
        # A request for a different saved station must not inherit Home sensors.
        at_home = loc.get("id") == get_active_location(cfg).get("id")

        async def load_station():
            weather = await get_station_weather(
                loc,
                forecast_model=model,
                poll_local=(lambda: poll_pws(pws_cfg, client=client)) if at_home else None,
                prefer_pws=prefer_pws,
                client=client,
            )
            if station is not None and not station.done():
                station.set_result(weather)
            return weather

        tasks = [
            load_station(),
            get_space_weather(lat=lat_f, lon=lon_f, client=client),
            get_marine_conditions(lat=lat_f, lon=lon_f, client=client),
        ]
        if include_synoptic:
            tasks.append(get_synoptic_map(lat=lat_f, lon=lon_f, client=client))
        results = await asyncio.gather(*tasks, return_exceptions=True)

        # A different station's newest packet must never replace the requested QTH.
        # Keep packets selectable explicitly through the inbox.
        if isinstance(results[0], Exception):
            raise HTTPException(status_code=503, detail="Station data unavailable")
        weather = results[0]
        if isinstance(results[1], Exception):
            raise HTTPException(status_code=503, detail="Space weather processing failed")
        space_wx = results[1]
        marine = results[2] if not isinstance(results[2], Exception) else {"available": False}
        synoptic = results[3] if (include_synoptic and len(results) > 3 and not isinstance(results[3], Exception)) else None

        # Refine marine safety using live wind & NWS alerts once weather arrives
        try:
            cur = weather.get("current") or {}
            if marine and marine.get("available"):
                from .providers.marine import beaufort_scale, compute_marine_safety

                fresh = weather["health"]["surface"]["state"] == "fresh"
                w_kt = cur.get("wind_kt") if fresh else None
                g_kt = cur.get("gust_kt") if fresh else None
                waves_fresh = (marine.get("wave_health") or {}).get("state") == "fresh"
                m_cur = marine.get("current") or {}
                m_cur["beaufort"] = beaufort_scale(w_kt)
                marine["safety"] = compute_marine_safety(
                    m_cur.get("wave_m") if waves_fresh else None,
                    (m_cur.get("swell_period_s") or m_cur.get("wave_period_s")) if waves_fresh else None,
                    w_kt,
                    g_kt,
                    m_cur.get("sst_c") if waves_fresh else None,
                    alerts=weather["alerts"] if weather["health"]["alerts"]["state"] == "fresh" else None,
                )
        except (ValueError, TypeError, KeyError):
            marine["safety"] = None

        if synoptic is not None:
            b = synoptic.get("bounds") or {}
            try:
                synoptic["buoy_pins"] = await get_ndbc_buoys_in_bounds(
                    float(b.get("lat_min", lat_f - 12)),
                    float(b.get("lat_max", lat_f + 12)),
                    float(b.get("lon_min", lon_f - 18)),
                    float(b.get("lon_max", lon_f + 18)),
                    limit=20,
                    client=client,
                )
            except Exception:
                synoptic["buoy_pins"] = []
            synoptic["hf_rx_pins"] = get_rx_map_pins()

    wx_bundle = build_wx_bundle(weather, space_wx, synoptic, marine=marine)
    bulletins = generate_wx_bulletins(weather, space_wx)

    rss_mb = round(PROC.memory_info().rss / (1024 * 1024), 1)
    cpu_pct = round(psutil.cpu_percent(interval=None), 1)
    latency_ms = int(round((time.perf_counter() - t0) * 1000))

    return {
        "location": loc,
        "weather": weather,
        "space_weather": space_wx,
        "synoptic": synoptic,
        "marine": marine,
        "wx_bundle": wx_bundle,
        "bulletins": bulletins,
        "hf_rx_meta": None,
        "hf_rx_packets": list_rx_packets(),
        "offline_readiness": get_offline_readiness(),
        "system": {
            "cpu_pct": cpu_pct,
            "mem_mb": rss_mb,
            "latency_ms": latency_ms,
        },
    }


@app.get("/api/weather/sager")
async def sager_point(
    request: Request,
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
    model: Literal["best_match", "gfs_seamless", "ecmwf_ifs025"] = "best_match",
) -> JSONResponse:
    async with _use_http_client(request) as client:
        result = await get_point_sager(lat, lon, model, client)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@app.get("/api/radar/mrms")
async def mrms_status(request: Request) -> JSONResponse:
    return JSONResponse(request.app.state.mrms.status(), headers={"Cache-Control": "no-store"})


@app.get("/api/radar/mrms/{stamp}")
async def mrms_frame(request: Request, stamp: int) -> Response:
    data = await request.app.state.mrms.read(stamp)
    if data is None:
        raise HTTPException(404, "Radar frame unavailable")
    return Response(data, media_type="application/octet-stream", headers={
        "Content-Encoding": "gzip", "Cache-Control": "private, max-age=3600, immutable",
    })


@app.get("/api/synoptic/viewport")
async def synoptic_viewport(
    request: Request,
    lat_min: float = Query(..., ge=-85.0, le=85.0),
    lat_max: float = Query(..., ge=-85.0, le=85.0),
    lon_min: float = Query(..., ge=-360.0, le=360.0),
    lon_max: float = Query(..., ge=-360.0, le=360.0),
    zoom: float = Query(default=6.0, ge=1.0, le=20.0),
    fhr: int = Query(default=0, ge=0, le=120),
    model: Literal["auto", "gfs", "hrrr", "rrfs"] = "auto",
    grid_only: bool = False,
    qth_lat: float | None = Query(default=None, ge=-90.0, le=90.0),
    qth_lon: float | None = Query(default=None, ge=-180.0, le=180.0),
) -> dict[str, Any]:
    """Select a model and slice the requested forecast hour for the map."""
    async with _use_http_client(request) as client:
        out = await get_synoptic_viewport(
            lat_min=lat_min,
            lat_max=lat_max,
            lon_min=lon_min,
            lon_max=lon_max,
            zoom=zoom,
            model=model,
            grid_only=grid_only,
            fhr=fhr,
            qth_lat=qth_lat,
            qth_lon=qth_lon,
            client=client,
        )
        if grid_only:
            return {**out, "viewport_zoom": zoom}
        try:
            out["buoy_pins"] = await get_ndbc_buoys_in_bounds(
                lat_min, lat_max, lon_min, lon_max, limit=24, client=client
            )
        except Exception:
            out["buoy_pins"] = []
        out["hf_rx_pins"] = get_rx_map_pins()
        return out


@app.get("/api/synoptic/observations")
async def synoptic_observations(
    request: Request,
    lat_min: float = Query(..., ge=-85, le=85),
    lat_max: float = Query(..., ge=-85, le=85),
    lon_min: float = Query(..., ge=-360, le=360),
    lon_max: float = Query(..., ge=-360, le=360),
    zoom: float = Query(default=6, ge=1, le=20),
    metars: bool = True,
    buoys: bool = True,
) -> dict[str, Any]:
    """Retrieve live layers independently so their providers can't delay a local grid."""
    _, _, limit, dlat, dlon = viewport_density(max(lat_max - lat_min, lon_max - lon_min), zoom)
    async with _use_http_client(request) as client:
        jobs = {"rainviewer": fetch_rainviewer_manifest(client)}
        if metars:
            jobs["metar_pins"] = fetch_bbox_metars(
                lat_min, lon_min, lat_max, lon_max, client, max_stations=limit,
                min_dlat=dlat, min_dlon=dlon, cache_prefix="vmetar",
            )
        if buoys:
            jobs["buoy_pins"] = get_ndbc_buoys_in_bounds(
                lat_min, lat_max, lon_min, lon_max, limit=24, client=client,
            )
        results = await asyncio.gather(*jobs.values(), return_exceptions=True)
    return {"hf_rx_pins": get_rx_map_pins(), **{
        key: value for key, value in zip(jobs, results) if not isinstance(value, BaseException)
    }}


@app.get("/api/locations/search")
async def locations_search(request: Request, q: str = Query(..., min_length=2)) -> dict[str, Any]:
    async with _use_http_client(request) as client:
        results = await search_locations(q, client=client)
    return {"query": q, "results": results}


@app.post("/api/locations")
async def locations_add(request: Request, body: LocationCreate) -> dict[str, Any]:
    icao = body.icao
    if not icao:
        async with _use_http_client(request) as client:
            nearest = await find_nearest_metar_station(body.lat, body.lon, client=client)
        if nearest:
            icao = nearest["icao"]
    # Another request may have saved settings or locations during the lookup.
    cfg = load_config()
    created = add_location(
        cfg,
        {
            "name": body.name,
            "lat": body.lat,
            "lon": body.lon,
            "grid": body.grid,
            "icao": icao,
            "timezone": body.timezone,
            "country_code": body.country_code,
            "region": body.region,
        },
        make_active=body.make_active,
    )
    return {"location": created, "config": cfg}


@app.delete("/api/locations/{loc_id}")
async def locations_delete(loc_id: str) -> dict[str, Any]:
    cfg = load_config()
    try:
        updated = remove_location(cfg, loc_id)
        return {"config": updated}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.patch("/api/config")
async def patch_config(request: Request) -> dict[str, Any]:
    try:
        patch = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid JSON body") from exc
    if not isinstance(patch, dict):
        raise HTTPException(status_code=400, detail="Expected JSON object")
    cfg = load_config()
    if "units" in patch:
        if not valid_units(patch["units"]):
            raise HTTPException(status_code=400, detail="Invalid display units")
        cfg["units"] = patch["units"]
    for key in ("callsign", "theme_id", "forecast_model", "active_location_id"):
        if key in patch:
            if not isinstance(patch[key], str):
                raise HTTPException(status_code=400, detail=f"Field '{key}' must be a string")
            cfg[key] = patch[key]
    for dict_key in ("pws", "radio", "map_layers"):
        if dict_key in patch and isinstance(patch[dict_key], dict):
            existing = cfg.get(dict_key)
            merged = dict(existing) if isinstance(existing, dict) else {}
            merged.update(patch[dict_key])
            cfg[dict_key] = merged
    save_config(cfg)
    active_theme = get_theme(cfg.get("theme_id", "signal_lab"))
    return {
        "config": cfg,
        "active_location": get_active_location(cfg),
        "active_theme": {k: v for k, v in active_theme.items() if k != "raw"},
    }


@app.get("/api/themes")
async def themes_list() -> dict[str, Any]:
    themes = list_themes()
    return {"themes": [{k: v for k, v in t.items() if k != "raw"} for t in themes]}


@app.post("/api/themes/import")
async def themes_import(body: ThemeImport) -> dict[str, Any]:
    try:
        saved = save_user_theme(body.id, body.theme)
        return {"theme": {k: v for k, v in saved.items() if k != "raw"}}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/themes/{theme_id}/export")
async def themes_export(theme_id: str) -> JSONResponse:
    t = get_theme(theme_id)
    safe_id = "".join(ch for ch in theme_id if ch.isalnum() or ch in ("-", "_")) or "theme"
    return JSONResponse(
        content=t["raw"],
        headers={"Content-Disposition": f'attachment; filename="{safe_id}_theme.json"'},
    )


@app.get("/api/pws/health")
async def pws_health() -> dict[str, Any]:
    return station_health(load_config().get("pws") or {})


@app.api_route("/api/pws/ecowitt", methods=["GET", "POST"])
async def pws_ecowitt_receiver(request: Request) -> dict[str, Any]:
    """Receive live push data from Ambient WS-2902 / Ecowitt Customized Server."""
    payload: dict[str, Any] = dict(request.query_params)
    if request.method == "POST":
        ct = request.headers.get("content-type", "")
        if "application/json" in ct:
            try:
                data = await request.json()
            except Exception as exc:
                raise HTTPException(status_code=400, detail="Invalid JSON payload") from exc
            if isinstance(data, dict):
                payload.update(data)
        else:
            try:
                form = await request.form()
            except Exception as exc:
                raise HTTPException(status_code=400, detail="Invalid form payload") from exc
            payload.update({k: v for k, v in form.items() if isinstance(v, str)})
    cfg = load_config()
    pws_cfg = cfg.setdefault("pws", {})
    name = pws_cfg.get("station_name") or "Local WS-2902"
    reading = ingest_ecowitt_payload(payload, station_name=name)
    # Auto-enable PWS on first live packet received
    if not pws_cfg.get("enabled"):
        pws_cfg["enabled"] = True
        save_config(cfg)
    return {"status": "ok", "reading": reading}


@app.post("/api/pws/simulate")
async def pws_simulate(request: Request) -> dict[str, Any]:
    """Inject a realistic WS-2902 local backyard sensor packet for testing PWS fusion."""
    body: dict[str, Any] = {}
    try:
        parsed = await request.json()
        if isinstance(parsed, dict):
            body = parsed
    except Exception:
        pass
    cfg = load_config()
    pws_cfg = cfg.setdefault("pws", {})
    name = pws_cfg.get("station_name") or "Backyard WS-2902"
    sample = {
        "stationtype": name,
        "tempf": body.get("tempf", 33.4),
        "humidity": body.get("humidity", 74),
        "baromrelin": body.get("baromrelin", 29.95),
        "windspeedmph": body.get("windspeedmph", 11.8),
        "windgustmph": body.get("windgustmph", 19.4),
        "winddir": body.get("winddir", 312),
        "rainratein": body.get("rainratein", 0.02),
        "dailyrainin": body.get("dailyrainin", 0.14),
        "solarradiation": body.get("solarradiation", 182.5),
        "uv": body.get("uv", 2),
        "tempinf": body.get("tempinf", 69.8),
        "humidityin": body.get("humidityin", 41),
    }
    reading = ingest_ecowitt_payload(sample, station_name=name, simulated=True)
    pws_cfg["enabled"] = True
    save_config(cfg)
    return {"status": "ok", "reading": reading, "config": cfg}


@app.post("/api/pws/clear")
async def pws_clear() -> dict[str, Any]:
    clear_latest_pws()
    cfg = load_config()
    cfg.setdefault("pws", {})["enabled"] = False
    save_config(cfg)
    return {"status": "ok", "config": cfg}


# ---------------------------------------------------------------------------
# Off-Grid HF Received Weather Store (wx_grid_v2 -> Weather Station)
# ---------------------------------------------------------------------------
@app.get("/api/hf-rx")
async def hf_rx_list() -> dict[str, Any]:
    return {"packets": list_rx_packets(), "pins": get_rx_map_pins()}


@app.post("/api/wx-bundle/ingest")
async def wx_bundle_ingest(body: WxBundleIngestRequest) -> dict[str, Any]:
    """Decode, CRC-32 verify, persist an incoming `wx_grid_v2` HF packet, and build its off-grid dashboard."""
    try:
        res = ingest_wx_packet(
            wire_b64=body.wire_b64,
            from_callsign=body.from_callsign,
            freq_hz=body.freq_hz,
            mode=body.mode,
            origin=body.origin,
            snr_db=body.snr_db,
            station_name=body.station_name,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    dash = build_dashboard_from_rx_packet(res["packet"])
    if dash.get("synoptic") is not None:
        dash["synoptic"]["hf_rx_pins"] = get_rx_map_pins()
    dash["hf_rx_packets"] = list_rx_packets()
    dash["offline_readiness"] = get_offline_readiness()
    return {"packet": res["packet"], "decoded": res["decoded"], "dashboard": dash}


@app.get("/api/hf-rx/{packet_id}/dashboard")
async def hf_rx_packet_dashboard(packet_id: str) -> dict[str, Any]:
    pkt = get_rx_packet(packet_id)
    if pkt is None:
        raise HTTPException(status_code=404, detail="HF-RX packet not found")
    dash = build_dashboard_from_rx_packet(pkt)
    if dash.get("synoptic") is not None:
        dash["synoptic"]["hf_rx_pins"] = get_rx_map_pins()
    dash["hf_rx_packets"] = list_rx_packets()
    dash["offline_readiness"] = get_offline_readiness()
    return dash


@app.delete("/api/hf-rx/{packet_id}")
async def hf_rx_delete(packet_id: str) -> dict[str, Any]:
    delete_rx_packet(packet_id)
    return {"packets": list_rx_packets(), "pins": get_rx_map_pins()}


@app.post("/api/hf-rx/simulate-peer")
async def hf_rx_simulate_peer(request: Request, body: SimulatePeerRequest) -> dict[str, Any]:
    """Generate a real local-GFS `wx_grid_v2` broadcast from a remote HF station and ingest it."""
    preset = _SIM_PEER_PRESETS.get(body.preset.lower(), _SIM_PEER_PRESETS["boston"])
    lat = body.lat if body.lat is not None else float(preset["lat"])
    lon = body.lon if body.lon is not None else float(preset["lon"])
    call = (body.from_callsign or preset["call"]).strip().upper()
    name = (body.station_name or preset["name"]).strip()
    async with _use_http_client(request) as client:
        grib = await fulfill_grib_request(
            lat_min=max(-80.0, lat - 8.0),
            lat_max=min(80.0, lat + 8.0),
            lon_min=lon - 12.0,
            lon_max=lon + 12.0,
            fhr=body.fhr,
            from_callsign=call,
            station_name=name,
            client=client,
        )
    v2 = grib.get("v2_binary") or {}
    wire_b64 = v2.get("wire_b64")
    if not wire_b64:
        raise HTTPException(status_code=503, detail="Unable to encode GFS packet for remote station")
    res = ingest_wx_packet(
        wire_b64=wire_b64,
        from_callsign=call,
        freq_hz=7074000,
        mode="SIM 4.07 kbps",
        snr_db=11.8,
        origin="simulation",
        station_name=name,
    )
    dash = build_dashboard_from_rx_packet(res["packet"])
    if dash.get("synoptic") is not None:
        dash["synoptic"]["hf_rx_pins"] = get_rx_map_pins()
    dash["hf_rx_packets"] = list_rx_packets()
    dash["offline_readiness"] = get_offline_readiness()
    return {"packet": res["packet"], "decoded": res["decoded"], "dashboard": dash}


# ---------------------------------------------------------------------------
# Winlink / Saildocs HF Weather Catalog & GRIB Responder
# ---------------------------------------------------------------------------
@app.get("/api/winlink/catalog")
async def winlink_catalog() -> dict[str, Any]:
    return {"products": list_winlink_catalog()}


@app.get("/api/winlink/product/{product_id}")
async def winlink_product(
    request: Request,
    product_id: str,
    refresh: bool = Query(default=False),
) -> dict[str, Any]:
    async with _use_http_client(request) as client:
        res = await fetch_winlink_product(product_id, client=client, force_refresh=refresh)
    if not res.get("ok") and "Unknown" in str(res.get("error", "")):
        raise HTTPException(status_code=404, detail=res.get("error"))
    return res


@app.post("/api/winlink/saildocs-estimate")
async def winlink_saildocs_estimate(body: SaildocsQueryRequest) -> dict[str, Any]:
    return build_saildocs_query(
        lat_min=body.lat_min,
        lat_max=body.lat_max,
        lon_min=body.lon_min,
        lon_max=body.lon_max,
        res_deg=body.res_deg,
        hours=tuple(body.hours),
        fields=tuple(body.fields),
    )


@app.post("/api/winlink/grib-request")
async def winlink_grib_request(request: Request, body: SaildocsQueryRequest) -> dict[str, Any]:
    async with _use_http_client(request) as client:
        res = await fulfill_grib_request(
            lat_min=body.lat_min,
            lat_max=body.lat_max,
            lon_min=body.lon_min,
            lon_max=body.lon_max,
            fhr=body.fhr,
            from_callsign=body.from_callsign,
            station_name=body.station_name,
            client=client,
        )
    if body.ingest and body.expected_wire_b64 is not None:
        if res.get("v2_binary", {}).get("wire_b64") != body.expected_wire_b64:
            raise HTTPException(status_code=409, detail="GFS data changed. Preview the new packet before saving.")
    if body.ingest and res.get("v2_binary", {}).get("wire_b64"):
        ing = ingest_wx_packet(
            wire_b64=res["v2_binary"]["wire_b64"],
            from_callsign=body.from_callsign,
            mode="LOCAL GFS",
            origin="local_gfs",
            station_name=body.station_name or f"Box {body.lat_min:.0f}..{body.lat_max:.0f}",
        )
        dash = build_dashboard_from_rx_packet(ing["packet"])
        if dash.get("synoptic") is not None:
            dash["synoptic"]["hf_rx_pins"] = get_rx_map_pins()
        dash["hf_rx_packets"] = list_rx_packets()
        dash["offline_readiness"] = get_offline_readiness()
        res["packet"] = ing["packet"]
        res["dashboard"] = dash
    return res


# ---------------------------------------------------------------------------
# Marine, Offshore Buoys & Time-Aware Passage Routing
# ---------------------------------------------------------------------------
@app.get("/api/marine")
async def marine_point(
    request: Request,
    lat: float = Query(..., ge=-85.0, le=85.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
) -> dict[str, Any]:
    async with _use_http_client(request) as client:
        return await get_marine_conditions(lat, lon, client=client)


@app.get("/api/marine/buoys")
async def marine_buoys(
    request: Request,
    lat_min: float = Query(..., ge=-85.0, le=85.0),
    lat_max: float = Query(..., ge=-85.0, le=85.0),
    lon_min: float = Query(..., ge=-360.0, le=360.0),
    lon_max: float = Query(..., ge=-360.0, le=360.0),
) -> dict[str, Any]:
    async with _use_http_client(request) as client:
        buoys = await get_ndbc_buoys_in_bounds(lat_min, lat_max, lon_min, lon_max, limit=30, client=client)
    return {"buoys": buoys}


@app.get("/api/route/presets")
async def route_presets() -> dict[str, Any]:
    return {"presets": ROUTE_PRESETS}


@app.post("/api/route/weather")
async def route_weather(request: Request, body: RouteWeatherRequest) -> dict[str, Any]:
    waypoints = [{"name": wp.name or f"WP{i + 1}", "lat": wp.lat, "lon": wp.lon} for i, wp in enumerate(body.waypoints)]
    async with _use_http_client(request) as client:
        try:
            return await compute_route_weather(
                waypoints=waypoints,
                speed_kt=body.speed_kt,
                departure_utc=body.departure_utc,
                client=client,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc


# ---------------------------------------------------------------------------
# Offline Vector Coastlines, Graticule & Off-Grid Pre-Stage Cache Manager
# ---------------------------------------------------------------------------
@app.get("/api/geo/coastlines")
async def geo_coastlines() -> dict[str, Any]:
    return get_offline_coastlines_geojson()


@app.get("/api/geo/graticule")
async def geo_graticule(step: int = Query(default=15, ge=5, le=45)) -> dict[str, Any]:
    return get_graticule_geojson(step_deg=step)


@app.get("/api/offline/readiness")
async def offline_readiness() -> dict[str, Any]:
    return get_offline_readiness()


@app.post("/api/offline/retry")
async def offline_retry(request: Request, body: RetryHoursRequest) -> dict[str, Any]:
    async with _use_http_client(request) as client:
        try:
            return await retry_missing_hours(client, body.model, body.cycle_utc, body.fhrs)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.post("/api/offline/prestage")
async def offline_prestage(request: Request, body: PrestageRequest | None = None) -> dict[str, Any]:
    cfg = load_config()
    loc = get_active_location(cfg)
    lat = body.lat if (body and body.lat is not None) else float(loc["lat"])
    lon = body.lon if (body and body.lon is not None) else float(loc["lon"])
    fhrs = tuple(body.fhrs) if (body and body.fhrs) else (0, 6, 12, 18, 24, 36, 48, 72)
    async with _use_http_client(request) as client:
        return await prestage_for_offgrid(lat=lat, lon=lon, fhrs=fhrs, client=client)


class _BuildAssets(StaticFiles):
    """Vite gives every production script and stylesheet a content hash."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if response.status_code == 200 and re.search(r"-[\w-]{8}\.(?:js|css)$", path):
            response.headers["Cache-Control"] = "private, max-age=31536000, immutable"
        return response


# Serve production React build when present
if FRONTEND_DIST.exists():
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.exists():
        app.mount("/assets", _BuildAssets(directory=str(assets_dir)), name="assets")

    _FRONTEND_DIST_RESOLVED = FRONTEND_DIST.resolve()

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str) -> FileResponse:
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="API endpoint not found")
        if full_path:
            candidate = (FRONTEND_DIST / full_path).resolve()
            if candidate.is_relative_to(_FRONTEND_DIST_RESOLVED) and candidate.exists() and candidate.is_file():
                return FileResponse(str(candidate))
        return FileResponse(str(FRONTEND_DIST / "index.html"), headers={"Cache-Control": "no-cache"})
