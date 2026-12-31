"""Real-time synoptic weather map engine: live MSLP isobars, H/L centers, wind barbs, fronts, radar & grayline."""
from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from .maidenhead import grayline_terminator
from .weather import c_to_f, kmh_to_kt

HEADERS = {"User-Agent": "HF-AI-Signal-Lab/1.0"}
_CACHE: dict[str, tuple[float, Any]] = {}


def _cache_get(key: str, ttl_s: float) -> Any | None:
    entry = _CACHE.get(key)
    if entry and (time.monotonic() - entry[0]) < ttl_s:
        return entry[1]
    return None


def _cache_set(key: str, value: Any) -> Any:
    _CACHE[key] = (time.monotonic(), value)
    return value


def _marching_squares_segments(
    lats: list[float],
    lons: list[float],
    grid: list[list[float]],
    level: float,
) -> list[tuple[tuple[float, float], tuple[float, float]]]:
    """Extract contour line segments for a given scalar level using Marching Squares."""
    ny = len(lats)
    nx = len(lons)
    segs: list[tuple[tuple[float, float], tuple[float, float]]] = []

    def interp(v1: float, v2: float, p1: float, p2: float) -> float:
        dv = v2 - v1
        if abs(dv) < 1e-9:
            return 0.5 * (p1 + p2)
        t = (level - v1) / dv
        t = max(0.0, min(1.0, t))
        return p1 + t * (p2 - p1)

    for j in range(ny - 1):
        lat0, lat1 = lats[j], lats[j + 1]
        for i in range(nx - 1):
            lon0, lon1 = lons[i], lons[i + 1]
            v00 = grid[j][i]
            v10 = grid[j][i + 1]
            v11 = grid[j + 1][i + 1]
            v01 = grid[j + 1][i]

            idx = (
                (1 if v00 >= level else 0)
                | (2 if v10 >= level else 0)
                | (4 if v11 >= level else 0)
                | (8 if v01 >= level else 0)
            )
            if idx == 0 or idx == 15:
                continue

            # Edge midpoints: bottom(0), right(1), top(2), left(3)
            e0 = (interp(v00, v10, lon0, lon1), lat0)
            e1 = (lon1, interp(v10, v11, lat0, lat1))
            e2 = (interp(v01, v11, lon0, lon1), lat1)
            e3 = (lon0, interp(v00, v01, lat0, lat1))

            table: dict[int, list[tuple[tuple[float, float], tuple[float, float]]]] = {
                1: [(e3, e0)],
                2: [(e0, e1)],
                3: [(e3, e1)],
                4: [(e1, e2)],
                5: [(e3, e0), (e1, e2)],
                6: [(e0, e2)],
                7: [(e3, e2)],
                8: [(e2, e3)],
                9: [(e0, e2)],
                10: [(e0, e1), (e2, e3)],
                11: [(e1, e2)],
                12: [(e1, e3)],
                13: [(e0, e1)],
                14: [(e3, e0)],
            }
            segs.extend(table.get(idx, []))
    return segs


def _stitch_segments(
    segs: list[tuple[tuple[float, float], tuple[float, float]]],
    eps: float = 1e-3,
) -> list[list[list[float]]]:
    """Chain unordered contour segments into smooth continuous polylines."""
    if not segs:
        return []

    def pt_key(p: tuple[float, float]) -> tuple[int, int]:
        return (int(round(p[0] / eps)), int(round(p[1] / eps)))

    adj: dict[tuple[int, int], list[int]] = {}
    for idx, (a, b) in enumerate(segs):
        adj.setdefault(pt_key(a), []).append(idx)
        adj.setdefault(pt_key(b), []).append(idx)

    used = [False] * len(segs)
    polylines: list[list[list[float]]] = []

    for start_idx in range(len(segs)):
        if used[start_idx]:
            continue
        used[start_idx] = True
        a, b = segs[start_idx]
        chain = [a, b]

        # Extend forward
        while True:
            k = pt_key(chain[-1])
            nxt = None
            for cand in adj.get(k, []):
                if not used[cand]:
                    nxt = cand
                    break
            if nxt is None:
                break
            used[nxt] = True
            p1, p2 = segs[nxt]
            chain.append(p2 if pt_key(p1) == k else p1)

        # Extend backward
        while True:
            k = pt_key(chain[0])
            nxt = None
            for cand in adj.get(k, []):
                if not used[cand]:
                    nxt = cand
                    break
            if nxt is None:
                break
            used[nxt] = True
            p1, p2 = segs[nxt]
            chain.insert(0, p2 if pt_key(p1) == k else p1)

        if len(chain) >= 2:
            # One pass of Chaikin smoothing for clean meteorological curves
            pts = [[round(p[0], 3), round(p[1], 3)] for p in chain]
            if len(pts) >= 4:
                smooth = [pts[0]]
                for k_i in range(len(pts) - 1):
                    x0, y0 = pts[k_i]
                    x1, y1 = pts[k_i + 1]
                    smooth.append([round(0.75 * x0 + 0.25 * x1, 3), round(0.75 * y0 + 0.25 * y1, 3)])
                    smooth.append([round(0.25 * x0 + 0.75 * x1, 3), round(0.25 * y0 + 0.75 * y1, 3)])
                smooth.append(pts[-1])
                pts = smooth
            polylines.append(pts)
    return polylines


def _find_pressure_centers(
    lats: list[float], lons: list[float], grid: list[list[float]]
) -> list[dict[str, Any]]:
    """Detect local High (H) and Low (L) pressure centers in the 2D MSLP grid."""
    ny, nx = len(lats), len(lons)
    centers: list[dict[str, Any]] = []
    for j in range(1, ny - 1):
        for i in range(1, nx - 1):
            val = grid[j][i]
            nbrs = [
                grid[j + dj][i + di]
                for dj in (-1, 0, 1)
                for di in (-1, 0, 1)
                if not (dj == 0 and di == 0)
            ]
            if val > max(nbrs) + 0.35 and val >= 1014.0:
                centers.append(
                    {"type": "H", "lat": round(lats[j], 2), "lon": round(lons[i], 2), "hpa": round(val, 1)}
                )
            elif val < min(nbrs) - 0.35 and val <= 1014.0:
                centers.append(
                    {"type": "L", "lat": round(lats[j], 2), "lon": round(lons[i], 2), "hpa": round(val, 1)}
                )

    # Fallback: always highlight regional highest H and lowest L if synoptic gradient is broad
    if not any(c["type"] == "H" for c in centers):
        best = max(
            ((grid[j][i], lats[j], lons[i]) for j in range(ny) for i in range(nx)),
            key=lambda x: x[0],
        )
        if best[0] >= 1015.0:
            centers.append({"type": "H", "lat": round(best[1], 2), "lon": round(best[2], 2), "hpa": round(best[0], 1)})
    if not any(c["type"] == "L" for c in centers):
        low = min(
            ((grid[j][i], lats[j], lons[i]) for j in range(ny) for i in range(nx)),
            key=lambda x: x[0],
        )
        if low[0] <= 1013.0:
            centers.append({"type": "L", "lat": round(low[1], 2), "lon": round(low[2], 2), "hpa": round(low[0], 1)})

    return centers[:6]


def _derive_baroclinic_fronts(
    lats: list[float],
    lons: list[float],
    temp_grid: list[list[float]],
    u_grid: list[list[float]],
    v_grid: list[list[float]],
    centers: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Derive approximate cold/warm frontal boundaries along strongest real thermal advection gradients."""
    ny, nx = len(lats), len(lons)
    cold_pts: list[tuple[float, float, float]] = []
    warm_pts: list[tuple[float, float, float]] = []

    for j in range(1, ny - 1):
        for i in range(1, nx - 1):
            dtdx = (temp_grid[j][i + 1] - temp_grid[j][i - 1]) / max(1e-3, (lons[i + 1] - lons[i - 1]))
            dtdy = (temp_grid[j + 1][i] - temp_grid[j - 1][i]) / max(1e-3, (lats[j + 1] - lats[j - 1]))
            grad = math.hypot(dtdx, dtdy)
            if grad < 0.35:
                continue
            # Thermal advection: -V · ∇T (negative = cold advection, positive = warm advection)
            adv = -(u_grid[j][i] * dtdx + v_grid[j][i] * dtdy)
            if adv < -2.0:
                cold_pts.append((lons[i], lats[j], abs(adv)))
            elif adv > 2.0:
                warm_pts.append((lons[i], lats[j], abs(adv)))

    fronts: list[dict[str, Any]] = []
    lows = [c for c in centers if c["type"] == "L"]
    anchor = (lows[0]["lon"], lows[0]["lat"]) if lows else None

    for ftype, pts in (("cold", cold_pts), ("warm", warm_pts)):
        if len(pts) < 3:
            continue
        pts.sort(key=lambda p: p[2], reverse=True)
        top = pts[:6]
        # Order southwest->northeast or west->east into a coherent frontal arc
        top.sort(key=lambda p: (p[0] + 0.5 * p[1]))
        coords = [[round(p[0], 2), round(p[1], 2)] for p in top]
        if anchor and math.hypot(coords[-1][0] - anchor[0], coords[-1][1] - anchor[1]) < 15.0:
            if ftype == "cold":
                coords.append([anchor[0], anchor[1]])
            else:
                coords.insert(0, [anchor[0], anchor[1]])
        if len(coords) >= 3:
            fronts.append({"type": ftype, "coordinates": coords})
    return fronts


async def fetch_rainviewer_manifest(client: httpx.AsyncClient) -> dict[str, Any]:
    cached = _cache_get("rainviewer", 180.0)
    if cached is not None:
        return cached
    try:
        r = await client.get("https://api.rainviewer.com/public/weather-maps.json")
        if r.status_code != 200:
            return {"host": "https://tilecache.rainviewer.com", "radar": [], "satellite": []}
        data = r.json()
        host = data.get("host") or "https://tilecache.rainviewer.com"
        radar_past = (data.get("radar") or {}).get("past") or []
        radar_nowcast = (data.get("radar") or {}).get("nowcast") or []
        radar_frames = [
            {
                "time": f["time"],
                "path": f["path"],
                "kind": "past",
                "tile_url": f"{host}{f['path']}/256/{{z}}/{{x}}/{{y}}/2/1_1.png",
            }
            for f in radar_past[-8:]
        ] + [
            {
                "time": f["time"],
                "path": f["path"],
                "kind": "nowcast",
                "tile_url": f"{host}{f['path']}/256/{{z}}/{{x}}/{{y}}/2/1_1.png",
            }
            for f in radar_nowcast[:3]
        ]
        sat_ir = ((data.get("satellite") or {}).get("infrared") or [])[-4:]
        sat_frames = [
            {
                "time": f["time"],
                "path": f["path"],
                "tile_url": f"{host}{f['path']}/256/{{z}}/{{x}}/{{y}}/0/0_0.png",
            }
            for f in sat_ir
        ]
        if not sat_frames:
            sat_frames = [
                {
                    "time": int(time.time()),
                    "path": "iem-goes-ir-4km",
                    "tile_url": "https://iem.weather.im/cache/tile.py/1.0.0/goes-ir-4km-900913/{z}/{x}/{y}.png",
                }
            ]
        return _cache_set(
            "rainviewer",
            {"host": host, "radar": radar_frames, "satellite": sat_frames},
        )
    except Exception:
        return {"host": "https://tilecache.rainviewer.com", "radar": [], "satellite": []}


async def fetch_regional_metars(
    lat: float, lon: float, client: httpx.AsyncClient
) -> list[dict[str, Any]]:
    cache_key = f"rmetar:{round(lat, 0)}:{round(lon, 0)}"
    cached = _cache_get(cache_key, 360.0)
    if cached is not None:
        return cached
    try:
        bbox = f"{max(-85, lat - 7.5):.2f},{max(-179, lon - 11.0):.2f},{min(85, lat + 7.5):.2f},{min(179, lon + 11.0):.2f}"
        r = await client.get(
            "https://aviationweather.gov/api/data/metar",
            params={"bbox": bbox, "format": "json"},
        )
        if r.status_code != 200:
            return []
        rows = r.json()
        if not isinstance(rows, list):
            return []
        # Spatially thin to ~25 well-spaced stations so map stays clean
        picked: list[dict[str, Any]] = []
        for row in rows:
            slat, slon, icao = row.get("lat"), row.get("lon"), row.get("icaoId")
            if slat is None or slon is None or not icao:
                continue
            slat_f, slon_f = float(slat), float(slon)
            if any(abs(slat_f - p["lat"]) < 1.3 and abs(slon_f - p["lon"]) < 1.8 for p in picked):
                continue
            temp_c = row.get("temp")
            picked.append(
                {
                    "icao": str(icao).upper(),
                    "name": row.get("name") or str(icao).upper(),
                    "lat": round(slat_f, 3),
                    "lon": round(slon_f, 3),
                    "temp_c": temp_c,
                    "temp_f": c_to_f(temp_c) if isinstance(temp_c, (int, float)) else None,
                    "wind_kt": row.get("wspd") or 0,
                    "wind_dir": row.get("wdir") if isinstance(row.get("wdir"), (int, float)) else 0,
                    "flt_cat": row.get("fltCat") or "VFR",
                    "raw": row.get("rawOb") or "",
                }
            )
            if len(picked) >= 24:
                break
        return _cache_set(cache_key, picked)
    except Exception:
        return []


async def get_synoptic_map(lat: float, lon: float) -> dict[str, Any]:
    """Fetch real regional synoptic pressure/wind/temp grid, radar loop, satellite, METARs & grayline."""
    cache_key = f"syn:{round(lat, 1)}:{round(lon, 1)}"
    cached = _cache_get(cache_key, 360.0)
    if cached is not None:
        # Always refresh live grayline position
        cached["grayline"] = grayline_terminator()
        return cached

    # 9x7 regional synoptic grid spanning ±12° lat × ±18° lon
    ny, nx = 7, 9
    lat_min = max(-78.0, lat - 12.0)
    lat_max = min(78.0, lat + 12.0)
    lon_min = lon - 18.0
    lon_max = lon + 18.0
    lats = [round(lat_min + j * (lat_max - lat_min) / (ny - 1), 2) for j in range(ny)]
    lons = [round(lon_min + i * (lon_max - lon_min) / (nx - 1), 2) for i in range(nx)]

    lat_list: list[str] = []
    lon_list: list[str] = []
    for lt in lats:
        for ln in lons:
            # Wrap longitude cleanly to [-180, 180]
            ln_w = ((ln + 180.0) % 360.0) - 180.0
            lat_list.append(f"{lt:.2f}")
            lon_list.append(f"{ln_w:.2f}")

    async with httpx.AsyncClient(timeout=14.0, headers=HEADERS) as client:
        grid_req = client.get(
            "https://api.open-meteo.com/v1/forecast",
            params={
                "latitude": ",".join(lat_list),
                "longitude": ",".join(lon_list),
                "current": "pressure_msl,wind_speed_10m,wind_direction_10m,temperature_2m",
                "forecast_days": 1,
            },
        )
        rv_req = fetch_rainviewer_manifest(client)
        metar_req = fetch_regional_metars(lat, lon, client)
        grid_resp, rv_data, metar_pins = await asyncio.gather(
            grid_req, rv_req, metar_req, return_exceptions=True
        )

    pressure_grid: list[list[float]] = [[1013.2] * nx for _ in range(ny)]
    temp_grid: list[list[float]] = [[10.0] * nx for _ in range(ny)]
    u_grid: list[list[float]] = [[0.0] * nx for _ in range(ny)]
    v_grid: list[list[float]] = [[0.0] * nx for _ in range(ny)]
    wind_barbs: list[dict[str, Any]] = []

    if isinstance(grid_resp, httpx.Response) and grid_resp.status_code == 200:
        items = grid_resp.json()
        if isinstance(items, dict):
            items = [items]
        for idx, item in enumerate(items):
            if idx >= ny * nx:
                break
            j = idx // nx
            i = idx % nx
            c = item.get("current") or {}
            p = float(c.get("pressure_msl") or 1013.2)
            t = float(c.get("temperature_2m") or 10.0)
            wkmh = float(c.get("wind_speed_10m") or 0.0)
            wkt = kmh_to_kt(wkmh) or 0.0
            wdir = float(c.get("wind_direction_10m") or 0.0)
            pressure_grid[j][i] = p
            temp_grid[j][i] = t
            # Meteorological vector components (wind blowing FROM wdir)
            rad = math.radians(wdir)
            u_grid[j][i] = -wkt * math.sin(rad)
            v_grid[j][i] = -wkt * math.cos(rad)
            # Keep every grid cell for clean wind barb field
            wind_barbs.append(
                {
                    "lat": lats[j],
                    "lon": ((lons[i] + 180.0) % 360.0) - 180.0,
                    "speed_kt": round(wkt, 1),
                    "dir_deg": round(wdir, 0),
                    "pressure_hpa": round(p, 1),
                    "temp_c": round(t, 1),
                    "temp_f": c_to_f(t),
                }
            )

    p_min = min(min(r) for r in pressure_grid)
    p_max = max(max(r) for r in pressure_grid)
    start_level = int(math.floor(p_min / 4.0) * 4)
    end_level = int(math.ceil(p_max / 4.0) * 4)
    isobars: list[dict[str, Any]] = []
    for level in range(start_level, end_level + 1, 4):
        segs = _marching_squares_segments(lats, lons, pressure_grid, float(level))
        lines = _stitch_segments(segs)
        if lines:
            isobars.append({"hpa": level, "lines": lines})

    centers = _find_pressure_centers(lats, lons, pressure_grid)
    fronts = _derive_baroclinic_fronts(lats, lons, temp_grid, u_grid, v_grid, centers)

    out = {
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "center": {"lat": lat, "lon": lon},
        "bounds": {"lat_min": lat_min, "lat_max": lat_max, "lon_min": lon_min, "lon_max": lon_max},
        "pressure_range": {"min_hpa": round(p_min, 1), "max_hpa": round(p_max, 1)},
        "isobars": isobars,
        "centers": centers,
        "fronts": fronts,
        "wind_barbs": wind_barbs,
        "metar_pins": metar_pins if isinstance(metar_pins, list) else [],
        "rainviewer": rv_data if isinstance(rv_data, dict) else {"radar": [], "satellite": []},
        "grayline": grayline_terminator(),
    }
    return _cache_set(cache_key, out)
