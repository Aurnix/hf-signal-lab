"""FastAPI backend for HF-AI Signal Lab — Weather Station & Comms Terminal."""
from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path
from typing import Any

import psutil
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .providers.config_store import (
    add_location,
    get_active_location,
    load_config,
    remove_location,
    save_config,
)
from .providers.geocoding import find_nearest_metar_station, search_locations
from .providers.pws import (
    clear_latest_pws,
    get_latest_pws,
    ingest_ecowitt_payload,
    poll_pws,
)
from .providers.space_weather import get_space_weather
from .providers.stations import COMMS_CONTACTS, HF_WEATHER_STATIONS
from .providers.synoptic import get_synoptic_map, get_synoptic_viewport
from .providers.themes import get_theme, list_themes, save_user_theme
from .providers.weather import get_station_weather
from .providers.wx_bundle import build_wx_bundle, generate_wx_bulletins

PROJECT_ROOT = Path(__file__).resolve().parents[1]
FRONTEND_DIST = PROJECT_ROOT / "frontend" / "dist"
START_TIME = time.monotonic()
PROC = psutil.Process(os.getpid())

app = FastAPI(title="HF-AI Signal Lab API", version="1.0.0-beta.1")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class LocationCreate(BaseModel):
    name: str
    lat: float
    lon: float
    grid: str | None = None
    icao: str | None = None
    timezone: str | None = "auto"
    country_code: str | None = ""
    region: str | None = ""
    make_active: bool = True


class ThemeImport(BaseModel):
    id: str
    theme: dict[str, Any]


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {"status": "ok", "version": "1.0.0-beta.1", "uptime_s": round(time.monotonic() - START_TIME, 1)}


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


@app.get("/api/dashboard")
async def dashboard(
    location_id: str | None = Query(default=None),
    include_synoptic: bool = Query(default=True),
) -> dict[str, Any]:
    """Fetch complete live Weather + Space Weather + Synoptic Map + WX Bundle in parallel."""
    t0 = time.perf_counter()
    cfg = load_config()
    if location_id:
        loc = next((x for x in cfg["locations"] if x["id"] == location_id), None)
        if loc is None:
            raise HTTPException(status_code=404, detail="Location not found")
    else:
        loc = get_active_location(cfg)

    pws_cfg = cfg.get("pws") or {}
    pws_reading = await poll_pws(pws_cfg)
    prefer_pws = bool(pws_cfg.get("prefer_local_surface", True))
    model = cfg.get("forecast_model") or "best_match"

    tasks = [
        get_station_weather(loc, forecast_model=model, pws_reading=pws_reading, prefer_pws=prefer_pws),
        get_space_weather(lat=float(loc["lat"]), lon=float(loc["lon"])),
    ]
    if include_synoptic:
        tasks.append(get_synoptic_map(lat=float(loc["lat"]), lon=float(loc["lon"])))

    results = await asyncio.gather(*tasks)
    weather = results[0]
    space_wx = results[1]
    synoptic = results[2] if include_synoptic else None

    wx_bundle = build_wx_bundle(weather, space_wx, synoptic)
    bulletins = generate_wx_bulletins(weather, space_wx)

    rss_mb = round(PROC.memory_info().rss / (1024 * 1024), 1)
    cpu_pct = round(psutil.cpu_percent(interval=None), 1)
    latency_ms = int(round((time.perf_counter() - t0) * 1000))

    return {
        "location": loc,
        "weather": weather,
        "space_weather": space_wx,
        "synoptic": synoptic,
        "wx_bundle": wx_bundle,
        "bulletins": bulletins,
        "system": {
            "cpu_pct": cpu_pct,
            "mem_mb": rss_mb,
            "latency_ms": latency_ms,
        },
    }


@app.get("/api/synoptic/viewport")
async def synoptic_viewport(
    lat_min: float = Query(..., ge=-85.0, le=85.0),
    lat_max: float = Query(..., ge=-85.0, le=85.0),
    lon_min: float = Query(..., ge=-360.0, le=360.0),
    lon_max: float = Query(..., ge=-360.0, le=360.0),
    zoom: float = Query(default=6.0, ge=1.0, le=20.0),
) -> dict[str, Any]:
    """Fetch a high-res 11x13 mesoscale synoptic grid tailored to the current map viewport."""
    return await get_synoptic_viewport(
        lat_min=lat_min,
        lat_max=lat_max,
        lon_min=lon_min,
        lon_max=lon_max,
        zoom=zoom,
    )


@app.get("/api/locations/search")
async def locations_search(q: str = Query(..., min_length=2)) -> dict[str, Any]:
    results = await search_locations(q)
    return {"query": q, "results": results}


@app.post("/api/locations")
async def locations_add(body: LocationCreate) -> dict[str, Any]:
    cfg = load_config()
    icao = body.icao
    if not icao:
        nearest = await find_nearest_metar_station(body.lat, body.lon)
        if nearest:
            icao = nearest["icao"]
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
    patch = await request.json()
    if not isinstance(patch, dict):
        raise HTTPException(status_code=400, detail="Expected JSON object")
    cfg = load_config()
    for key in ("callsign", "theme_id", "units", "forecast_model", "active_location_id"):
        if key in patch:
            cfg[key] = patch[key]
    for dict_key in ("pws", "radio", "map_layers"):
        if dict_key in patch and isinstance(patch[dict_key], dict):
            merged = dict(cfg.get(dict_key) or {})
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
    return JSONResponse(
        content=t["raw"],
        headers={"Content-Disposition": f'attachment; filename="{theme_id}_theme.json"'},
    )


@app.api_route("/api/pws/ecowitt", methods=["GET", "POST"])
async def pws_ecowitt_receiver(request: Request) -> dict[str, Any]:
    """Receive live push data from Ambient WS-2902 / Ecowitt Customized Server."""
    payload: dict[str, Any] = dict(request.query_params)
    if request.method == "POST":
        ct = request.headers.get("content-type", "")
        if "application/json" in ct:
            data = await request.json()
            if isinstance(data, dict):
                payload.update(data)
        else:
            form = await request.form()
            payload.update({k: v for k, v in form.items()})
    cfg = load_config()
    name = (cfg.get("pws") or {}).get("station_name") or "Local WS-2902"
    reading = ingest_ecowitt_payload(payload, station_name=name)
    # Auto-enable PWS on first live packet received
    if not (cfg.get("pws") or {}).get("enabled"):
        cfg["pws"]["enabled"] = True
        save_config(cfg)
    return {"status": "ok", "reading": reading}


@app.post("/api/pws/simulate")
async def pws_simulate(request: Request) -> dict[str, Any]:
    """Inject a realistic WS-2902 local backyard sensor packet for testing PWS fusion."""
    body = {}
    try:
        body = await request.json()
    except Exception:
        pass
    cfg = load_config()
    name = (cfg.get("pws") or {}).get("station_name") or "Backyard WS-2902"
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
    reading = ingest_ecowitt_payload(sample, station_name=name)
    cfg["pws"]["enabled"] = True
    save_config(cfg)
    return {"status": "ok", "reading": reading, "config": cfg}


@app.post("/api/pws/clear")
async def pws_clear() -> dict[str, Any]:
    clear_latest_pws()
    cfg = load_config()
    cfg["pws"]["enabled"] = False
    save_config(cfg)
    return {"status": "ok", "config": cfg}


# Serve production React build when present
if FRONTEND_DIST.exists():
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str) -> FileResponse:
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="API endpoint not found")
        candidate = FRONTEND_DIST / full_path
        if full_path and candidate.exists() and candidate.is_file():
            return FileResponse(str(candidate))
        return FileResponse(str(FRONTEND_DIST / "index.html"))
