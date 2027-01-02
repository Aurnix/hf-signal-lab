"""Real-time synoptic weather map engine: live MSLP isobars, H/L centers, wind barbs, fronts, radar & grayline."""
from __future__ import annotations

from collections import OrderedDict
import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any

import httpx
import numpy as np

from . import gfs_global, hrrr_conus, rrfs_conus
from .maidenhead import grayline_terminator
from .weather import c_to_f, decode_metar_conditions, kmh_to_kt

HEADERS = {"User-Agent": "Aurnix-Skywave/1.0"}
USE_GLOBAL_GFS = True
USE_CONUS_HRRR = True
NEXRAD_HD_TILE_URL = (
    "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/{z}/{x}/{y}.png"
)
_CACHE_MAX_ENTRIES = 128
_CACHE: OrderedDict[str, tuple[float, Any]] = OrderedDict()

# Bounded store of raw 2D synoptic grids for zero-API-cost local mesoscale re-contouring on 429/zoom
_RAW_GRID_MAX = 32
_RAW_GRIDS: OrderedDict[str, dict[str, Any]] = OrderedDict()

# Rolling 60-second Open-Meteo coordinate budget tracker (free tier ~600 coords/min)
_OM_COORDS_WINDOW: list[tuple[float, int]] = []
_OM_COOLDOWN_UNTIL: float = 0.0


def _om_recent_coords() -> int:
    now = time.monotonic()
    cutoff = now - 60.0
    while _OM_COORDS_WINDOW and _OM_COORDS_WINDOW[0][0] < cutoff:
        _OM_COORDS_WINDOW.pop(0)
    return sum(n for _, n in _OM_COORDS_WINDOW)


def _om_record_coords(n: int) -> None:
    _OM_COORDS_WINDOW.append((time.monotonic(), n))
    _om_recent_coords()


def _om_in_cooldown() -> bool:
    return time.monotonic() < _OM_COOLDOWN_UNTIL


def _om_trip_cooldown(seconds: float = 25.0) -> None:
    global _OM_COOLDOWN_UNTIL
    _OM_COOLDOWN_UNTIL = max(_OM_COOLDOWN_UNTIL, time.monotonic() + seconds)


def _store_raw_grid(
    key: str,
    lats: list[float],
    lons: list[float],
    pressure: list[list[float]],
    temp: list[list[float]],
    u: list[list[float]],
    v: list[list[float]],
) -> None:
    _RAW_GRIDS[key] = {
        "stored_at": time.monotonic(),
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "lat_min": min(lats),
        "lat_max": max(lats),
        "lon_min": min(lons),
        "lon_max": max(lons),
        "lats": list(lats),
        "lons": list(lons),
        "pressure": [list(r) for r in pressure],
        "temp": [list(r) for r in temp],
        "u": [list(r) for r in u],
        "v": [list(r) for r in v],
    }
    _RAW_GRIDS.move_to_end(key)
    while len(_RAW_GRIDS) > _RAW_GRID_MAX:
        _RAW_GRIDS.popitem(last=False)


def _sample_bilinear(
    lats: list[float], lons: list[float], grid: list[list[float]], lat: float, lon: float
) -> float:
    ny, nx = len(lats), len(lons)
    # Clamp coordinates cleanly inside cached domain
    if lat <= lats[0]:
        j0, ty = 0, 0.0
    elif lat >= lats[-1]:
        j0, ty = ny - 2, 1.0
    else:
        j0 = 0
        for j in range(ny - 1):
            if lats[j] <= lat <= lats[j + 1]:
                j0 = j
                break
        denom = max(1e-9, lats[j0 + 1] - lats[j0])
        ty = (lat - lats[j0]) / denom

    if lon <= lons[0]:
        i0, tx = 0, 0.0
    elif lon >= lons[-1]:
        i0, tx = nx - 2, 1.0
    else:
        i0 = 0
        for i in range(nx - 1):
            if lons[i] <= lon <= lons[i + 1]:
                i0 = i
                break
        denom = max(1e-9, lons[i0 + 1] - lons[i0])
        tx = (lon - lons[i0]) / denom

    v00 = grid[j0][i0]
    v10 = grid[j0][i0 + 1]
    v01 = grid[j0 + 1][i0]
    v11 = grid[j0 + 1][i0 + 1]
    bot = v00 * (1.0 - tx) + v10 * tx
    top = v01 * (1.0 - tx) + v11 * tx
    return bot * (1.0 - ty) + top * ty


def _find_best_cached_grid(
    lat_min: float, lat_max: float, lon_min: float, lon_max: float
) -> dict[str, Any] | None:
    """Return the freshest cached raw grid with best spatial coverage of the requested viewport."""
    best: dict[str, Any] | None = None
    best_score = 0.0
    req_area = max(1e-4, (lat_max - lat_min) * (lon_max - lon_min))
    now = time.monotonic()

    for entry in reversed(_RAW_GRIDS.values()):
        # Ignore grids older than 45 minutes
        if (now - entry["stored_at"]) > 2700.0:
            continue
        ov_lat = max(0.0, min(lat_max, entry["lat_max"]) - max(lat_min, entry["lat_min"]))
        ov_lon = max(0.0, min(lon_max, entry["lon_max"]) - max(lon_min, entry["lon_min"]))
        if ov_lat <= 0.0 or ov_lon <= 0.0:
            continue
        cov = (ov_lat * ov_lon) / req_area
        if cov < 0.25:
            continue
        # Prefer higher coverage, then finer native grid spacing
        cell_deg = max(
            1e-3,
            (entry["lat_max"] - entry["lat_min"]) / max(1, len(entry["lats"]) - 1),
        )
        score = cov * 100.0 + min(25.0, 4.0 / cell_deg)
        if score > best_score:
            best_score = score
            best = entry
    return best


def _slice_cached_synoptic(
    cached_grid: dict[str, Any],
    *,
    center_lat: float,
    center_lon: float,
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    step_hpa: int,
    derive_fronts: bool,
    rv_payload: dict[str, Any],
    metar_pins: list[dict[str, Any]],
) -> dict[str, Any]:
    """Synthesize a smooth high-res mesoscale synoptic payload locally from an overlapping cached grid."""
    # Intersect requested viewport with cached grid domain so we never extrapolate garbage
    s_lat_min = max(lat_min, cached_grid["lat_min"])
    s_lat_max = min(lat_max, cached_grid["lat_max"])
    s_lon_min = max(lon_min, cached_grid["lon_min"])
    s_lon_max = min(lon_max, cached_grid["lon_max"])
    if s_lat_max - s_lat_min < 0.1 or s_lon_max - s_lon_min < 0.1:
        s_lat_min, s_lat_max = cached_grid["lat_min"], cached_grid["lat_max"]
        s_lon_min, s_lon_max = cached_grid["lon_min"], cached_grid["lon_max"]

    ny, nx = 11, 13
    lats = [round(s_lat_min + j * (s_lat_max - s_lat_min) / (ny - 1), 4) for j in range(ny)]
    lons = [round(s_lon_min + i * (s_lon_max - s_lon_min) / (nx - 1), 4) for i in range(nx)]

    c_lats = cached_grid["lats"]
    c_lons = cached_grid["lons"]
    pressure_grid: list[list[float]] = [[1013.2] * nx for _ in range(ny)]
    temp_grid: list[list[float]] = [[10.0] * nx for _ in range(ny)]
    u_grid: list[list[float]] = [[0.0] * nx for _ in range(ny)]
    v_grid: list[list[float]] = [[0.0] * nx for _ in range(ny)]
    wind_barbs: list[dict[str, Any]] = []

    for j, lt in enumerate(lats):
        for i, ln in enumerate(lons):
            p = _sample_bilinear(c_lats, c_lons, cached_grid["pressure"], lt, ln)
            t = _sample_bilinear(c_lats, c_lons, cached_grid["temp"], lt, ln)
            u = _sample_bilinear(c_lats, c_lons, cached_grid["u"], lt, ln)
            v = _sample_bilinear(c_lats, c_lons, cached_grid["v"], lt, ln)
            pressure_grid[j][i] = p
            temp_grid[j][i] = t
            u_grid[j][i] = u
            v_grid[j][i] = v
            spd = math.hypot(u, v)
            wdir = (math.degrees(math.atan2(-u, -v)) + 360.0) % 360.0 if spd > 0.1 else 0.0
            wind_barbs.append(
                {
                    "lat": round(lt, 3),
                    "lon": round(((ln + 180.0) % 360.0) - 180.0, 3),
                    "speed_kt": round(spd, 1),
                    "dir_deg": round(wdir, 0),
                    "pressure_hpa": round(p, 1),
                    "temp_c": round(t, 1),
                    "temp_f": c_to_f(t),
                }
            )

    p_min = min(min(r) for r in pressure_grid)
    p_max = max(max(r) for r in pressure_grid)
    up_lats, up_lons, up_pressure = _upsample_grid_bilinear(lats, lons, pressure_grid, factor=2)
    cell_span = min(
        abs(up_lats[1] - up_lats[0]) if len(up_lats) > 1 else 1.0,
        abs(up_lons[1] - up_lons[0]) if len(up_lons) > 1 else 1.0,
    )
    stitch_eps = max(1e-5, min(1e-3, cell_span * 0.05))
    decimals = 4 if cell_span < 0.5 else 3
    min_poly_len = cell_span * 0.5

    start_level = int(math.floor(p_min / float(step_hpa)) * step_hpa)
    end_level = int(math.ceil(p_max / float(step_hpa)) * step_hpa)
    isobars: list[dict[str, Any]] = []
    for level in range(start_level, end_level + 1, step_hpa):
        segs = _marching_squares_segments(up_lats, up_lons, up_pressure, float(level))
        lines = _stitch_segments(segs, eps=stitch_eps, decimals=decimals, min_length=min_poly_len)
        if lines:
            isobars.append({"hpa": level, "lines": lines})

    min_prominence = 0.35 if step_hpa >= 4 else 0.25
    centers = _find_pressure_centers(lats, lons, pressure_grid, min_prominence=min_prominence)
    fronts = (
        _derive_baroclinic_fronts(lats, lons, temp_grid, u_grid, v_grid, centers)
        if derive_fronts
        else []
    )
    if "nexrad_hd_tile_url" not in rv_payload:
        rv_payload = {**rv_payload, "nexrad_hd_tile_url": NEXRAD_HD_TILE_URL}

    return {
        "fetched_at": cached_grid["fetched_at"],
        "center": {"lat": round(center_lat, 4), "lon": round(center_lon, 4)},
        "bounds": {
            "lat_min": round(s_lat_min, 4),
            "lat_max": round(s_lat_max, 4),
            "lon_min": round(s_lon_min, 4),
            "lon_max": round(s_lon_max, 4),
        },
        "grid_resolution": f"{ny}x{nx} (cached)",
        "grid_points": len(wind_barbs),
        "grid_state": "stale",
        "model_tier": "Open-Meteo",
        "hrrr_warming": False,
        "hrrr_status": hrrr_conus.get_hrrr_status(),
        "qth_forecast": None,
        "isobar_step_hpa": step_hpa,
        "pressure_range": {"min_hpa": round(p_min, 1), "max_hpa": round(p_max, 1)},
        "isobars": isobars,
        "centers": centers,
        "fronts": fronts,
        "wind_barbs": wind_barbs,
        "metar_pins": metar_pins,
        "rainviewer": rv_payload,
        "grayline": grayline_terminator(),
    }


def _cache_get(key: str, ttl_s: float) -> Any | None:
    entry = _CACHE.get(key)
    if entry is not None and (time.monotonic() - entry[0]) < ttl_s:
        _CACHE.move_to_end(key)
        return entry[1]
    return None


def _cache_get_stale(key: str) -> Any | None:
    entry = _CACHE.get(key)
    if entry is not None:
        _CACHE.move_to_end(key)
        return entry[1]
    return None


def _cache_set(key: str, value: Any, age_offset_s: float = 0.0) -> Any:
    _CACHE[key] = (time.monotonic() - age_offset_s, value)
    _CACHE.move_to_end(key)
    while len(_CACHE) > _CACHE_MAX_ENTRIES:
        _CACHE.popitem(last=False)
    return value


def _upsample_grid_bilinear(
    lats: list[float],
    lons: list[float],
    grid: list[list[float]],
    factor: int = 2,
) -> tuple[list[float], list[float], list[list[float]]]:
    """Bilinearly upsample a rectilinear 2D scalar grid by an integer factor for smooth contours."""
    ny, nx = len(lats), len(lons)
    if factor <= 1 or ny < 2 or nx < 2:
        return lats, lons, grid

    up_lats: list[float] = []
    for j in range(ny - 1):
        lat0, lat1 = lats[j], lats[j + 1]
        for s in range(factor):
            up_lats.append(lat0 + (lat1 - lat0) * (s / factor))
    up_lats.append(lats[-1])

    up_lons: list[float] = []
    for i in range(nx - 1):
        lon0, lon1 = lons[i], lons[i + 1]
        for s in range(factor):
            up_lons.append(lon0 + (lon1 - lon0) * (s / factor))
    up_lons.append(lons[-1])

    up_ny = len(up_lats)
    up_nx = len(up_lons)
    up_grid: list[list[float]] = [[0.0] * up_nx for _ in range(up_ny)]

    for uj in range(up_ny):
        j0 = min(uj // factor, ny - 2)
        ty = (uj - j0 * factor) / factor
        for ui in range(up_nx):
            i0 = min(ui // factor, nx - 2)
            tx = (ui - i0 * factor) / factor
            v00 = grid[j0][i0]
            v10 = grid[j0][i0 + 1]
            v01 = grid[j0 + 1][i0]
            v11 = grid[j0 + 1][i0 + 1]
            top = v01 * (1.0 - tx) + v11 * tx
            bot = v00 * (1.0 - tx) + v10 * tx
            up_grid[uj][ui] = bot * (1.0 - ty) + top * ty

    return up_lats, up_lons, up_grid


def _choose_isobar_step(lat_span: float, lon_span: float) -> int:
    """Select zoom-adaptive isobar contour interval in hPa."""
    span = max(lat_span, lon_span)
    if span > 16.0:
        return 4
    if span >= 6.0:
        return 2
    return 1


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
            if idx == 0 or idx == 15 or not math.isfinite(v00 + v01 + v10 + v11):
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
            for seg_a, seg_b in table.get(idx, []):
                if math.hypot(seg_b[0] - seg_a[0], seg_b[1] - seg_a[1]) >= 1e-9:
                    segs.append((seg_a, seg_b))
    return segs


def _dedupe_consecutive(pts: list[list[float]]) -> list[list[float]]:
    out: list[list[float]] = []
    for p in pts:
        if not out or p[0] != out[-1][0] or p[1] != out[-1][1]:
            out.append(p)
    return out


def _stitch_segments(
    segs: list[tuple[tuple[float, float], tuple[float, float]]],
    eps: float = 1e-3,
    decimals: int = 3,
    min_length: float = 0.0,
) -> list[list[list[float]]]:
    """Chain unordered contour segments into smooth continuous polylines, dropping degenerate stubs."""
    if not segs:
        return []

    def pt_key(p: tuple[float, float]) -> tuple[int, int]:
        return (int(round(p[0] / eps)), int(round(p[1] / eps)))

    clean_segs: list[tuple[tuple[float, float], tuple[float, float]]] = []
    for a, b in segs:
        if math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-9:
            continue
        if pt_key(a) == pt_key(b):
            continue
        clean_segs.append((a, b))
    if not clean_segs:
        return []

    adj: dict[tuple[int, int], list[int]] = {}
    for idx, (a, b) in enumerate(clean_segs):
        adj.setdefault(pt_key(a), []).append(idx)
        adj.setdefault(pt_key(b), []).append(idx)

    used = [False] * len(clean_segs)
    polylines: list[list[list[float]]] = []
    min_total_len = max((10.0 ** (-decimals)) * 2.0, min_length)

    for start_idx in range(len(clean_segs)):
        if used[start_idx]:
            continue
        used[start_idx] = True
        a, b = clean_segs[start_idx]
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
            p1, p2 = clean_segs[nxt]
            cand_pt = p2 if pt_key(p1) == k else p1
            if pt_key(cand_pt) != k:
                chain.append(cand_pt)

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
            p1, p2 = clean_segs[nxt]
            cand_pt = p2 if pt_key(p1) == k else p1
            if pt_key(cand_pt) != k:
                chain.insert(0, cand_pt)

        pts = _dedupe_consecutive([[round(p[0], decimals), round(p[1], decimals)] for p in chain])
        if len(pts) < 3:
            continue

        if len(pts) >= 4:
            # One pass of Chaikin smoothing for clean meteorological curves
            smooth = [pts[0]]
            for k_i in range(len(pts) - 1):
                x0, y0 = pts[k_i]
                x1, y1 = pts[k_i + 1]
                smooth.append(
                    [round(0.75 * x0 + 0.25 * x1, decimals), round(0.75 * y0 + 0.25 * y1, decimals)]
                )
                smooth.append(
                    [round(0.25 * x0 + 0.75 * x1, decimals), round(0.25 * y0 + 0.75 * y1, decimals)]
                )
            smooth.append(pts[-1])
            pts = _dedupe_consecutive(smooth)

        if len(pts) < 3 or len({(p[0], p[1]) for p in pts}) < 3:
            continue

        total_len = sum(
            math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1])
            for k in range(len(pts) - 1)
        )
        if total_len <= min_total_len:
            continue
        polylines.append(pts)
    return polylines


def _find_pressure_centers(
    lats: list[float],
    lons: list[float],
    grid: list[list[float]],
    min_prominence: float = 0.35,
) -> list[dict[str, Any]]:
    """Detect well-spaced High (H) and Low (L) pressure centers in the 2D MSLP grid."""
    ny, nx = len(lats), len(lons)
    lat_span = abs(lats[-1] - lats[0]) if ny > 1 else 10.0
    lon_span = abs(lons[-1] - lons[0]) if nx > 1 else 10.0
    min_sep = max(5.5, min(14.0, max(lat_span, lon_span) * 0.14))

    candidates: list[tuple[float, dict[str, Any]]] = []
    for j in range(1, ny - 1):
        for i in range(1, nx - 1):
            val = grid[j][i]
            nbrs = [
                grid[j + dj][i + di]
                for dj in (-1, 0, 1)
                for di in (-1, 0, 1)
                if not (dj == 0 and di == 0)
            ]
            if not math.isfinite(val + sum(nbrs)):
                continue
            if val > max(nbrs) + min_prominence and val >= 1016.0:
                strength = val - 1013.2
                candidates.append(
                    (
                        strength,
                        {"type": "H", "lat": round(lats[j], 2), "lon": round(lons[i], 2), "hpa": round(val, 1)},
                    )
                )
            elif val < min(nbrs) - min_prominence and val <= 1010.0:
                strength = 1013.2 - val
                candidates.append(
                    (
                        strength,
                        {"type": "L", "lat": round(lats[j], 2), "lon": round(lons[i], 2), "hpa": round(val, 1)},
                    )
                )

    # Sort strongest extrema first and enforce minimum geographic separation so H/L never overlap
    candidates.sort(key=lambda x: x[0], reverse=True)
    centers: list[dict[str, Any]] = []
    for _, cand in candidates:
        if any(
            math.hypot(cand["lat"] - c["lat"], cand["lon"] - c["lon"]) < min_sep
            for c in centers
        ):
            continue
        centers.append(cand)
        if len(centers) >= 6:
            break

    # Fallback: highlight dominant regional H or L if none met strict interior prominence
    if not any(c["type"] == "H" for c in centers):
        best = max(
            ((grid[j][i], lats[j], lons[i]) for j in range(1, ny - 1) for i in range(1, nx - 1)),
            key=lambda x: x[0],
            default=(0.0, 0.0, 0.0),
        )
        if best[0] >= 1016.0 and not any(
            math.hypot(best[1] - c["lat"], best[2] - c["lon"]) < min_sep * 0.7 for c in centers
        ):
            centers.append({"type": "H", "lat": round(best[1], 2), "lon": round(best[2], 2), "hpa": round(best[0], 1)})
    if not any(c["type"] == "L" for c in centers):
        low = min(
            ((grid[j][i], lats[j], lons[i]) for j in range(1, ny - 1) for i in range(1, nx - 1)),
            key=lambda x: x[0],
            default=(9999.0, 0.0, 0.0),
        )
        if low[0] <= 1010.0 and not any(
            math.hypot(low[1] - c["lat"], low[2] - c["lon"]) < min_sep * 0.7 for c in centers
        ):
            centers.append({"type": "L", "lat": round(low[1], 2), "lon": round(low[2], 2), "hpa": round(low[0], 1)})

    return centers[:6]


def _model_fronts(
    state: dict[str, Any], regional: bool,
    lat_min: float, lat_max: float, lon_min: float, lon_max: float,
) -> list[dict[str, Any]]:
    """Analyze fixed 30° sectors at 2° spacing, once per model run and lead.

    Every sector owns its interior samples and reads a one-cell halo for
    derivatives. The viewport only selects sectors, never the analysis grid.
    The bounded cache expires with the parent grid, including on run changes.
    """
    tiles = state.setdefault("_front_tiles", {})
    result = []
    sample = hrrr_conus._sample_hrrr_bilinear if regional else gfs_global._sample_global_bilinear
    for south in range(-90, 90, 30):
        if south > lat_max or south + 30 < lat_min:
            continue
        for west in range(-180, 180, 30):
            if not any(west + shift <= lon_max and west + shift + 30 >= lon_min
                       for shift in (-360, 0, 360)):
                continue
            key = (south, west)
            if key not in tiles:
                lats = np.arange(south - 1, south + 32, 2)
                lons = np.arange(west - 1, west + 32, 2)
                if regional:
                    lats = lats[(lats >= hrrr_conus.GRID_LAT_MIN) & (lats <= hrrr_conus.GRID_LAT_MAX)]
                    lons = lons[(lons >= hrrr_conus.GRID_LON_MIN) & (lons <= hrrr_conus.GRID_LON_MAX)]
                else:
                    lats = lats[abs(lats) <= 90]
                if min(len(lats), len(lons)) < 3:
                    tiles[key] = []
                    continue
                fields = [sample(state[name], lats, lons).tolist() for name in ("tmp2m", "u10", "v10")]
                tiles[key] = _derive_baroclinic_fronts(lats.tolist(), lons.tolist(), *fields, [])
            for front in tiles[key]:
                xs, ys = zip(*front["coordinates"])
                if max(ys) >= lat_min and min(ys) <= lat_max and any(
                    max(xs) + shift >= lon_min and min(xs) + shift <= lon_max
                    for shift in (-360, 0, 360)
                ):
                    result.append(front)
    return result


def _derive_baroclinic_fronts(
    lats: list[float],
    lons: list[float],
    temp_grid: list[list[float]],
    u_grid: list[list[float]],
    v_grid: list[list[float]],
    centers: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Derive spatially contiguous cold/warm frontal arcs along strong real thermal advection troughs."""
    ny, nx = len(lats), len(lons)
    if ny < 3 or nx < 3:
        return []
    lat_span = abs(lats[-1] - lats[0])
    lon_span = abs(lons[-1] - lons[0])
    max_span = max(lat_span, lon_span)
    # Fronts are synoptic-scale features (meaningful between 6° and 85° spans)
    if max_span < 6.0 or max_span > 85.0:
        return []

    cell_d = math.hypot(lat_span / max(1, ny - 1), lon_span / max(1, nx - 1))
    link_radius = cell_d * 2.2

    cold_pts: list[tuple[float, float, float]] = []
    warm_pts: list[tuple[float, float, float]] = []

    for j in range(1, ny - 1):
        for i in range(1, nx - 1):
            dtdx = (temp_grid[j][i + 1] - temp_grid[j][i - 1]) / max(1e-3, abs(lons[i + 1] - lons[i - 1]))
            dtdy = (temp_grid[j + 1][i] - temp_grid[j - 1][i]) / max(1e-3, abs(lats[j + 1] - lats[j - 1]))
            grad = math.hypot(dtdx, dtdy)
            if grad < 0.42:
                continue
            adv = -(u_grid[j][i] * dtdx + v_grid[j][i] * dtdy)
            if adv < -2.6:
                cold_pts.append((lons[i], lats[j], abs(adv)))
            elif adv > 2.6:
                warm_pts.append((lons[i], lats[j], abs(adv)))

    def _build_contiguous_chain(pts: list[tuple[float, float, float]]) -> list[list[float]]:
        if len(pts) < 3:
            return []
        # Seed chain at the strongest baroclinic point and grow smoothly via nearest unused neighbor
        pts_sorted = sorted(pts, key=lambda p: p[2], reverse=True)[:18]
        used = [False] * len(pts_sorted)
        used[0] = True
        chain: list[tuple[float, float]] = [(pts_sorted[0][0], pts_sorted[0][1])]

        for _ in range(7):
            # Try extending from either end of the chain, preferring forward progression without sharp reversals
            best_choice: tuple[float, int, bool] | None = None
            for idx, (px, py, _strength) in enumerate(pts_sorted):
                if used[idx]:
                    continue
                d_tail = math.hypot(px - chain[-1][0], py - chain[-1][1])
                if d_tail <= link_radius:
                    if len(chain) >= 2:
                        vx, vy = chain[-1][0] - chain[-2][0], chain[-1][1] - chain[-2][1]
                        wx, wy = px - chain[-1][0], py - chain[-1][1]
                        dot = vx * wx + vy * wy
                        if dot < 0:
                            d_tail = 1e9  # prevent tight hook/reversal
                    if d_tail <= link_radius and (best_choice is None or d_tail < best_choice[0]):
                        best_choice = (d_tail, idx, True)

                d_head = math.hypot(px - chain[0][0], py - chain[0][1])
                if d_head <= link_radius:
                    if len(chain) >= 2:
                        vx, vy = chain[0][0] - chain[1][0], chain[0][1] - chain[1][1]
                        wx, wy = px - chain[0][0], py - chain[0][1]
                        dot = vx * wx + vy * wy
                        if dot < 0:
                            d_head = 1e9
                    if d_head <= link_radius and (best_choice is None or d_head < best_choice[0]):
                        best_choice = (d_head, idx, False)

            if best_choice is None:
                break
            _, pick_idx, at_tail = best_choice
            used[pick_idx] = True
            pt = (pts_sorted[pick_idx][0], pts_sorted[pick_idx][1])
            if at_tail:
                chain.append(pt)
            else:
                chain.insert(0, pt)

        if len(chain) < 3:
            return []
        # Orient west->east / southwest->northeast so front pips point consistently equatorward/poleward
        if chain[0][0] > chain[-1][0]:
            chain.reverse()
        raw = _dedupe_consecutive([[round(p[0], 2), round(p[1], 2)] for p in chain])
        if len(raw) >= 4:
            smooth = [raw[0]]
            for k in range(len(raw) - 1):
                x0, y0 = raw[k]
                x1, y1 = raw[k + 1]
                smooth.append([round(0.75 * x0 + 0.25 * x1, 2), round(0.75 * y0 + 0.25 * y1, 2)])
                smooth.append([round(0.25 * x0 + 0.75 * x1, 2), round(0.25 * y0 + 0.75 * y1, 2)])
            smooth.append(raw[-1])
            raw = _dedupe_consecutive(smooth)
        return raw if len(raw) >= 3 else []

    fronts: list[dict[str, Any]] = []
    for ftype, pts in (("cold", cold_pts), ("warm", warm_pts)):
        coords = _build_contiguous_chain(pts)
        if len(coords) >= 3:
            fronts.append({"type": ftype, "coordinates": coords})
    return fronts


def _empty_rainviewer() -> dict[str, Any]:
    return {
        "host": "https://tilecache.rainviewer.com",
        "radar": [],
        "satellite": [],
        "nexrad_hd_tile_url": NEXRAD_HD_TILE_URL,
    }


async def fetch_rainviewer_manifest(client: httpx.AsyncClient) -> dict[str, Any]:
    cached = _cache_get("rainviewer", 180.0)
    if cached is not None:
        return cached
    try:
        r = await client.get("https://api.rainviewer.com/public/weather-maps.json", timeout=10.0)
        if r.status_code != 200:
            return _cache_get_stale("rainviewer") or _empty_rainviewer()
        data = r.json()
        if not isinstance(data, dict):
            return _cache_get_stale("rainviewer") or _empty_rainviewer()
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
            if isinstance(f, dict) and "time" in f and "path" in f
        ] + [
            {
                "time": f["time"],
                "path": f["path"],
                "kind": "nowcast",
                "tile_url": f"{host}{f['path']}/256/{{z}}/{{x}}/{{y}}/2/1_1.png",
            }
            for f in radar_nowcast[:3]
            if isinstance(f, dict) and "time" in f and "path" in f
        ]
        sat_ir = ((data.get("satellite") or {}).get("infrared") or [])[-4:]
        sat_frames = [
            {
                "time": f["time"],
                "path": f["path"],
                "tile_url": f"{host}{f['path']}/256/{{z}}/{{x}}/{{y}}/0/0_0.png",
            }
            for f in sat_ir
            if isinstance(f, dict) and "time" in f and "path" in f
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
            {
                "host": host,
                "radar": radar_frames,
                "satellite": sat_frames,
                "nexrad_hd_tile_url": NEXRAD_HD_TILE_URL,
            },
        )
    except Exception:
        return _cache_get_stale("rainviewer") or _empty_rainviewer()


async def fetch_bbox_metars(
    lat_min: float,
    lon_min: float,
    lat_max: float,
    lon_max: float,
    client: httpx.AsyncClient,
    *,
    max_stations: int = 36,
    min_dlat: float = 1.0,
    min_dlon: float = 1.4,
    cache_prefix: str = "rmetar",
) -> list[dict[str, Any]]:
    la0 = max(-85.0, min(85.0, lat_min))
    la1 = max(-85.0, min(85.0, lat_max))
    lo0 = max(-179.9, min(179.9, lon_min))
    lo1 = max(-179.9, min(179.9, lon_max))
    if la1 <= la0 or lo1 <= lo0:
        return []

    cache_key = (
        f"{cache_prefix}:{round(la0, 1)}:{round(lo0, 1)}:"
        f"{round(la1, 1)}:{round(lo1, 1)}:{max_stations}"
    )
    cached = _cache_get(cache_key, 360.0)
    if cached is not None:
        return cached
    try:
        bbox = f"{la0:.2f},{lo0:.2f},{la1:.2f},{lo1:.2f}"
        r = await client.get(
            "https://aviationweather.gov/api/data/metar",
            params={"bbox": bbox, "format": "json"},
            timeout=10.0,
        )
        if r.status_code != 200:
            return _cache_get_stale(cache_key) or []
        rows = r.json()
        if not isinstance(rows, list):
            return _cache_get_stale(cache_key) or []
        picked: list[dict[str, Any]] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            slat, slon, icao = row.get("lat"), row.get("lon"), row.get("icaoId")
            if slat is None or slon is None or not icao:
                continue
            try:
                slat_f, slon_f = float(slat), float(slon)
            except (TypeError, ValueError):
                continue
            if any(abs(slat_f - p["lat"]) < min_dlat and abs(slon_f - p["lon"]) < min_dlon for p in picked):
                continue
            temp_c = row.get("temp")
            conditions = decode_metar_conditions(row)
            picked.append(
                {
                    "icao": str(icao).upper(),
                    "name": row.get("name") or str(icao).upper(),
                    "lat": round(slat_f, 3),
                    "lon": round(slon_f, 3),
                    "temp_c": temp_c,
                    "temp_f": c_to_f(temp_c) if isinstance(temp_c, (int, float)) else None,
                    "wind_kt": conditions["wind_kt"],
                    "wind_dir": conditions["wind_dir_deg"],
                    "wind_dir_card": conditions["wind_dir_card"],
                    "flt_cat": conditions["flight_cat"],
                    "raw": row.get("rawOb") or "",
                }
            )
            if len(picked) >= max_stations:
                break
        return _cache_set(cache_key, picked)
    except Exception:
        return _cache_get_stale(cache_key) or []


async def fetch_regional_metars(
    lat: float, lon: float, client: httpx.AsyncClient
) -> list[dict[str, Any]]:
    return await fetch_bbox_metars(
        lat - 7.5,
        lon - 11.0,
        lat + 7.5,
        lon + 11.0,
        client,
        max_stations=36,
        min_dlat=0.9,
        min_dlon=1.25,
        cache_prefix="rmetar",
    )


def _chunk_open_meteo_coords(
    lats: list[float], lons: list[float], num_batches: int = 2
) -> list[tuple[int, list[str], list[str]]]:
    """Split a ny*nx grid into balanced coordinate batches to stay within Open-Meteo URL limits."""
    total = len(lats) * len(lons)
    flat_lats: list[str] = []
    flat_lons: list[str] = []
    for lt in lats:
        for ln in lons:
            ln_w = ((ln + 180.0) % 360.0) - 180.0
            flat_lats.append(f"{lt:.3f}")
            flat_lons.append(f"{ln_w:.3f}")

    batch_size = max(1, math.ceil(total / max(1, num_batches)))
    batches: list[tuple[int, list[str], list[str]]] = []
    for start in range(0, total, batch_size):
        batches.append((start, flat_lats[start : start + batch_size], flat_lons[start : start + batch_size]))
    return batches


async def _build_synoptic_payload(
    *,
    center_lat: float,
    center_lon: float,
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    ny: int,
    nx: int,
    step_hpa: int,
    metar_max: int,
    metar_dlat: float,
    metar_dlon: float,
    metar_prefix: str,
    num_batches: int = 2,
    upsample_factor: int = 2,
    derive_fronts: bool = True,
    client: httpx.AsyncClient | None = None,
    cached_rv: dict[str, Any] | None = None,
    cached_metars: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], bool, bool]:
    lats = [round(lat_min + j * (lat_max - lat_min) / (ny - 1), 3) for j in range(ny)]
    lons = [round(lon_min + i * (lon_max - lon_min) / (nx - 1), 3) for i in range(nx)]
    batches = _chunk_open_meteo_coords(lats, lons, num_batches=num_batches)
    _om_record_coords(ny * nx)

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=14.0, headers=HEADERS)
    try:
        tasks: list[Any] = [
            client.get(
                "https://api.open-meteo.com/v1/forecast",
                params={
                    "latitude": ",".join(b_lats),
                    "longitude": ",".join(b_lons),
                    "current": "pressure_msl,wind_speed_10m,wind_direction_10m,temperature_2m",
                    "forecast_days": 1,
                },
                timeout=14.0,
            )
            for _, b_lats, b_lons in batches
        ]
        rv_idx: int | None = None
        if cached_rv is None:
            rv_idx = len(tasks)
            tasks.append(fetch_rainviewer_manifest(client))
        metar_idx: int | None = None
        if cached_metars is None:
            metar_idx = len(tasks)
            tasks.append(
                fetch_bbox_metars(
                    lat_min,
                    lon_min,
                    lat_max,
                    lon_max,
                    client,
                    max_stations=metar_max,
                    min_dlat=metar_dlat,
                    min_dlon=metar_dlon,
                    cache_prefix=metar_prefix,
                )
            )
        results = await asyncio.gather(*tasks, return_exceptions=True)
    finally:
        if close_client:
            await client.aclose()

    grid_resps = results[: len(batches)]
    rv_data = results[rv_idx] if rv_idx is not None else cached_rv
    metar_pins = results[metar_idx] if metar_idx is not None else cached_metars

    pressure_grid: list[list[float]] = [[1013.2] * nx for _ in range(ny)]
    temp_grid: list[list[float]] = [[10.0] * nx for _ in range(ny)]
    u_grid: list[list[float]] = [[0.0] * nx for _ in range(ny)]
    v_grid: list[list[float]] = [[0.0] * nx for _ in range(ny)]
    wind_barbs: list[dict[str, Any]] = []
    ok_batches = 0
    hit_rate_limit = False

    for (start_idx, b_lats, _), resp in zip(batches, grid_resps):
        if isinstance(resp, httpx.Response) and resp.status_code == 429:
            hit_rate_limit = True
            _om_trip_cooldown(25.0)
            continue
        if not (isinstance(resp, httpx.Response) and resp.status_code == 200):
            continue
        try:
            items = resp.json()
        except Exception:
            continue
        if isinstance(items, dict):
            items = [items]
        if not isinstance(items, list) or len(items) < len(b_lats):
            continue
        ok_batches += 1
        for offset, item in enumerate(items[: len(b_lats)]):
            if not isinstance(item, dict):
                continue
            idx = start_idx + offset
            if idx >= ny * nx:
                break
            j = idx // nx
            i = idx % nx
            c = item.get("current") or {}
            p_raw = c.get("pressure_msl")
            t_raw = c.get("temperature_2m")
            w_raw = c.get("wind_speed_10m")
            d_raw = c.get("wind_direction_10m")
            if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in (p_raw, t_raw, w_raw, d_raw)):
                continue
            p, t, wkmh, wdir = map(float, (p_raw, t_raw, w_raw, d_raw))
            wkt = kmh_to_kt(wkmh)
            pressure_grid[j][i] = p
            temp_grid[j][i] = t
            # Meteorological vector components (wind blowing FROM wdir)
            rad = math.radians(wdir)
            u_grid[j][i] = -wkt * math.sin(rad)
            v_grid[j][i] = -wkt * math.cos(rad)
            wind_barbs.append(
                {
                    "lat": round(lats[j], 3),
                    "lon": round(((lons[i] + 180.0) % 360.0) - 180.0, 3),
                    "speed_kt": round(wkt, 1),
                    "dir_deg": round(wdir, 0),
                    "pressure_hpa": round(p, 1),
                    "temp_c": round(t, 1),
                    "temp_f": c_to_f(t),
                }
            )

    all_ok = ok_batches == len(batches) and len(wind_barbs) == ny * nx
    if all_ok:
        _store_raw_grid(
            f"{ny}x{nx}:{round(lat_min, 2)}:{round(lat_max, 2)}:{round(lon_min, 2)}:{round(lon_max, 2)}",
            lats,
            lons,
            pressure_grid,
            temp_grid,
            u_grid,
            v_grid,
        )
        p_min = min(min(r) for r in pressure_grid)
        p_max = max(max(r) for r in pressure_grid)

        # Bilinear 2x upsampling before Marching Squares for smooth meteorological contours
        up_lats, up_lons, up_pressure = _upsample_grid_bilinear(
            lats, lons, pressure_grid, factor=upsample_factor
        )
        cell_span = min(
            abs(up_lats[1] - up_lats[0]) if len(up_lats) > 1 else 1.0,
            abs(up_lons[1] - up_lons[0]) if len(up_lons) > 1 else 1.0,
        )
        stitch_eps = max(1e-5, min(1e-3, cell_span * 0.05))
        decimals = 4 if cell_span < 0.5 else 3
        min_poly_len = cell_span * 0.5

        start_level = int(math.floor(p_min / float(step_hpa)) * step_hpa)
        end_level = int(math.ceil(p_max / float(step_hpa)) * step_hpa)
        isobars: list[dict[str, Any]] = []
        for level in range(start_level, end_level + 1, step_hpa):
            segs = _marching_squares_segments(up_lats, up_lons, up_pressure, float(level))
            lines = _stitch_segments(segs, eps=stitch_eps, decimals=decimals, min_length=min_poly_len)
            if lines:
                isobars.append({"hpa": level, "lines": lines})

        min_prominence = 0.35 if step_hpa >= 4 else 0.25
        centers = _find_pressure_centers(lats, lons, pressure_grid, min_prominence=min_prominence)
        fronts = (
            _derive_baroclinic_fronts(lats, lons, temp_grid, u_grid, v_grid, centers)
            if derive_fronts
            else []
        )
    else:
        p_vals = [b["pressure_hpa"] for b in wind_barbs]
        p_min = min(p_vals) if p_vals else None
        p_max = max(p_vals) if p_vals else None
        isobars = []
        centers = []
        fronts = []

    rv_payload = rv_data if isinstance(rv_data, dict) else _empty_rainviewer()
    if "nexrad_hd_tile_url" not in rv_payload:
        rv_payload = {**rv_payload, "nexrad_hd_tile_url": NEXRAD_HD_TILE_URL}

    out = {
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "center": {"lat": round(center_lat, 4), "lon": round(center_lon, 4)},
        "bounds": {
            "lat_min": round(lat_min, 4),
            "lat_max": round(lat_max, 4),
            "lon_min": round(lon_min, 4),
            "lon_max": round(lon_max, 4),
        },
        "grid_resolution": f"{ny}x{nx}",
        "grid_points": len(wind_barbs),
        "grid_state": "fresh" if all_ok else "partial" if wind_barbs else "unavailable",
        "model_tier": "Open-Meteo",
        "hrrr_warming": False,
        "hrrr_status": hrrr_conus.get_hrrr_status(),
        "qth_forecast": None,
        "isobar_step_hpa": step_hpa,
        "pressure_range": {"min_hpa": round(p_min, 1) if p_min is not None else None,
                           "max_hpa": round(p_max, 1) if p_max is not None else None},
        "isobars": isobars,
        "centers": centers,
        "fronts": fronts,
        "wind_barbs": wind_barbs,
        "metar_pins": metar_pins if isinstance(metar_pins, list) else [],
        "rainviewer": rv_payload,
        "grayline": grayline_terminator(),
    }
    return out, all_ok, hit_rate_limit


def _merge_stale_synoptic(stale: dict[str, Any], fresh_out: dict[str, Any]) -> dict[str, Any]:
    merged = {**stale, "grid_state": "stale", "grayline": grayline_terminator()}
    if (fresh_out.get("rainviewer") or {}).get("radar"):
        merged["rainviewer"] = fresh_out["rainviewer"]
    if fresh_out.get("metar_pins"):
        merged["metar_pins"] = fresh_out["metar_pins"]
    return merged


async def _build_from_gridded_slice(
    sl: dict[str, Any],
    *,
    center_lat: float,
    center_lon: float,
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    step_hpa: int,
    metar_max: int,
    metar_dlat: float,
    metar_dlon: float,
    metar_prefix: str,
    fronts: list[dict[str, Any]],
    include_live_metars: bool,
    client: httpx.AsyncClient,
    data_source: str,
    model_tier: str,
    grid_resolution: str,
    qth_forecast: dict[str, Any] | None,
    hrrr_warming: bool = False,
    extra_fields: dict[str, Any] | None = None,
    overlays: tuple[dict[str, Any], list[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Build a synoptic payload from a locally sliced model grid + live radar & METARs."""
    if overlays is None:
        tasks: list[Any] = [fetch_rainviewer_manifest(client)]
        if include_live_metars:
            tasks.append(
                fetch_bbox_metars(
                    lat_min, lon_min, lat_max, lon_max, client,
                    max_stations=metar_max, min_dlat=metar_dlat, min_dlon=metar_dlon,
                    cache_prefix=metar_prefix,
                )
            )
        res = await asyncio.gather(*tasks, return_exceptions=True)
        rv_res = res[0]
        metar_res = res[1] if len(res) > 1 else []
    else:
        rv_res, metar_res = overlays
    rv_payload = rv_res if isinstance(rv_res, dict) else _empty_rainviewer()
    if "nexrad_hd_tile_url" not in rv_payload:
        rv_payload = {**rv_payload, "nexrad_hd_tile_url": NEXRAD_HD_TILE_URL}
    metar_pins = metar_res if isinstance(metar_res, list) else []

    c_lats = sl["contour_lats"]
    c_lons = sl["contour_lons"]
    c_press = sl["contour_pressure"]
    b_lats = sl["barb_lats"]
    b_lons = sl["barb_lons"]
    b_press = sl["barb_pressure"]
    b_temp = sl["barb_temp"]
    b_u = sl["barb_u"]
    b_v = sl["barb_v"]

    pressures = [p for row in c_press for p in row if math.isfinite(p)]
    p_min, p_max = min(pressures), max(pressures)

    cell_span = min(
        abs(c_lats[1] - c_lats[0]) if len(c_lats) > 1 else 0.25,
        abs(c_lons[1] - c_lons[0]) if len(c_lons) > 1 else 0.25,
    )
    stitch_eps = max(1e-5, min(1e-3, cell_span * 0.06))
    decimals = 4 if cell_span < 0.5 else 3
    min_poly_len = cell_span * 0.5

    start_level = int(math.floor(p_min / float(step_hpa)) * step_hpa)
    end_level = int(math.ceil(p_max / float(step_hpa)) * step_hpa)
    isobars: list[dict[str, Any]] = []
    for level in range(start_level, end_level + 1, step_hpa):
        segs = _marching_squares_segments(c_lats, c_lons, c_press, float(level))
        lines = _stitch_segments(segs, eps=stitch_eps, decimals=decimals, min_length=min_poly_len)
        if lines:
            isobars.append({"hpa": level, "lines": lines})

    min_prominence = 0.35 if step_hpa >= 4 else 0.25
    centers = _find_pressure_centers(b_lats, b_lons, b_press, min_prominence=min_prominence)
    wind_barbs: list[dict[str, Any]] = []
    for j, lt in enumerate(b_lats):
        for i, ln in enumerate(b_lons):
            u = b_u[j][i]
            v = b_v[j][i]
            if not math.isfinite(u + v + b_press[j][i] + b_temp[j][i]):
                continue
            spd = math.hypot(u, v)
            wdir = (math.degrees(math.atan2(-u, -v)) + 360.0) % 360.0 if spd > 0.1 else 0.0
            t = b_temp[j][i]
            wind_barbs.append(
                {
                    "lat": round(lt, 3),
                    "lon": round(((ln + 180.0) % 360.0) - 180.0, 3),
                    "speed_kt": round(spd, 1),
                    "dir_deg": round(wdir, 0),
                    "pressure_hpa": round(b_press[j][i], 1),
                    "temp_c": round(t, 1),
                    "temp_f": c_to_f(t),
                }
            )

    payload: dict[str, Any] = {
        "fetched_at": sl["fetched_at"],
        "center": {"lat": round(center_lat, 4), "lon": round(center_lon, 4)},
        "bounds": {
            "lat_min": round(lat_min, 4),
            "lat_max": round(lat_max, 4),
            "lon_min": round(lon_min, 4),
            "lon_max": round(lon_max, 4),
        },
        "data_source": data_source,
        "model_tier": model_tier,
        "model": model_tier.split()[0].lower(),
        "forecast_hour": sl["fhr"],
        "valid_time": sl["valid_time"],
        "available_fhrs": list(gfs_global.AVAILABLE_FHRS),
        "cached_fhrs": gfs_global.get_cached_fhrs(),
        "hrrr_warming": bool(hrrr_warming),
        "hrrr_status": hrrr_conus.get_hrrr_status(),
        "qth_forecast": qth_forecast,
        "grid_resolution": grid_resolution,
        "grid_points": sl["native_points"],
        "isobar_step_hpa": step_hpa,
        "pressure_range": {"min_hpa": round(p_min, 1), "max_hpa": round(p_max, 1)},
        "isobars": isobars,
        "centers": centers,
        "fronts": fronts,
        "wind_barbs": wind_barbs,
        "metar_pins": metar_pins,
        "rainviewer": rv_payload,
        "grayline": grayline_terminator(),
    }
    if extra_fields:
        payload.update(extra_fields)
    return payload


async def _build_from_gfs_global(
    gfs_state: dict[str, Any],
    *,
    center_lat: float,
    center_lon: float,
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    barb_ny: int,
    barb_nx: int,
    step_hpa: int,
    metar_max: int,
    metar_dlat: float,
    metar_dlon: float,
    metar_prefix: str,
    include_live_metars: bool = True,
    client: httpx.AsyncClient,
    qth_lat: float | None = None,
    qth_lon: float | None = None,
    hrrr_warming: bool = False,
    overlays: tuple[dict[str, Any], list[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Slice global 0.25° NOAA GFS arrays locally (<15ms, zero rate limits) + merge live radar & METARs."""
    sl = gfs_global.slice_gfs_region(
        gfs_state,
        lat_min=lat_min,
        lat_max=lat_max,
        lon_min=lon_min,
        lon_max=lon_max,
        barb_ny=barb_ny,
        barb_nx=barb_nx,
    )
    pt_lat = qth_lat if qth_lat is not None and qth_lon is not None else center_lat
    pt_lon = qth_lon if qth_lat is not None and qth_lon is not None else center_lon
    qth_forecast = gfs_global.sample_gfs_point(gfs_state, pt_lat, pt_lon)
    return await _build_from_gridded_slice(
        sl,
        center_lat=center_lat,
        center_lon=center_lon,
        lat_min=lat_min,
        lat_max=lat_max,
        lon_min=lon_min,
        lon_max=lon_max,
        step_hpa=step_hpa,
        metar_max=metar_max,
        metar_dlat=metar_dlat,
        metar_dlon=metar_dlon,
        metar_prefix=metar_prefix,
        fronts=_model_fronts(gfs_state, False, lat_min, lat_max, lon_min, lon_max),
        extra_fields={"gfs_cycle": sl["cycle_label"], "gfs_cycle_short": sl["cycle_short"]},
        include_live_metars=include_live_metars,
        client=client,
        data_source="gfs_0p25_global",
        model_tier="GFS 0.25°",
        grid_resolution=f"GFS 0.25° ({sl['cycle_short']})",
        qth_forecast=qth_forecast,
        hrrr_warming=hrrr_warming,
        overlays=overlays,
    )


async def get_synoptic_map(
    lat: float,
    lon: float,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Fetch regional synoptic chart: prefers local NOAA GFS 0.25° global grid, falls back to Open-Meteo."""
    # 13x17 regional view spanning ±12° lat × ±18° lon
    lat_min = max(-78.0, lat - 12.0)
    lat_max = min(78.0, lat + 12.0)
    lon_min = lon - 18.0
    lon_max = lon + 18.0

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=14.0, headers=HEADERS)
    try:
        overlays = None
        if USE_GLOBAL_GFS:
            # The regional bounds are already known. Fetch radar and airport
            # observations during the grid download, also reusing them on fallback.
            gfs_state, radar, metars = await asyncio.gather(
                gfs_global.ensure_global_gfs(client),
                fetch_rainviewer_manifest(client),
                fetch_bbox_metars(lat_min, lon_min, lat_max, lon_max, client,
                                  max_stations=36, min_dlat=0.9, min_dlon=1.25, cache_prefix="rmetar"),
                return_exceptions=True,
            )
            overlays = (radar if isinstance(radar, dict) else _empty_rainviewer(),
                        metars if isinstance(metars, list) else [])
            if isinstance(gfs_state, BaseException):
                gfs_state = None
            if gfs_state is not None:
                return await _build_from_gfs_global(
                    gfs_state,
                    center_lat=lat,
                    center_lon=lon,
                    lat_min=lat_min,
                    lat_max=lat_max,
                    lon_min=lon_min,
                    lon_max=lon_max,
                    barb_ny=13,
                    barb_nx=17,
                    step_hpa=4,
                    metar_max=36,
                    metar_dlat=0.9,
                    metar_dlon=1.25,
                    metar_prefix="rmetar",
                    client=client,
                    qth_lat=lat,
                    qth_lon=lon,
                    overlays=overlays,
                )

        cache_key = f"syn:{round(lat, 1)}:{round(lon, 1)}"
        cached = _cache_get(cache_key, 360.0)
        if cached is not None:
            return {**cached, "grayline": grayline_terminator()}

        out, all_ok, hit_rate_limit = await _build_synoptic_payload(
            center_lat=lat,
            center_lon=lon,
            lat_min=lat_min,
            lat_max=lat_max,
            lon_min=lon_min,
            lon_max=lon_max,
            ny=13,
            nx=17,
            step_hpa=4,
            metar_max=36,
            metar_dlat=0.9,
            metar_dlon=1.25,
            metar_prefix="rmetar",
            num_batches=2,
            upsample_factor=2,
            derive_fronts=True,
            client=client,
            cached_rv=overlays[0] if overlays else None,
            cached_metars=overlays[1] if overlays else None,
        )
        if all_ok:
            _cache_set(cache_key, out)
            return out

        stale = _cache_get_stale(cache_key)
        if stale is not None:
            return _merge_stale_synoptic(stale, out)

        if hit_rate_limit:
            # Cold-start 429 on 221-pt grid: retry once with a lighter 7x9 single-batch grid
            lite_out, lite_ok, _ = await _build_synoptic_payload(
                center_lat=lat,
                center_lon=lon,
                lat_min=lat_min,
                lat_max=lat_max,
                lon_min=lon_min,
                lon_max=lon_max,
                ny=7,
                nx=9,
                step_hpa=4,
                metar_max=36,
                metar_dlat=0.9,
                metar_dlon=1.25,
                metar_prefix="rmetar",
                num_batches=1,
                upsample_factor=2,
                derive_fronts=True,
                client=client,
                cached_rv=out["rainviewer"],
                cached_metars=out["metar_pins"],
            )
            if lite_ok:
                # Cache degraded grid for ~120s so we retry full resolution once rate limit eases
                _cache_set(cache_key, lite_out, age_offset_s=240.0)
                return lite_out
        return out
    finally:
        if close_client:
            await client.aclose()


def viewport_density(ref_span: float, zoom: float) -> tuple[int, int, int, float, float]:
    # Denser barb field on wide hemispheric/global zoom so the whole screen has uniform barbs
    if ref_span > 80.0:
        barb_ny, barb_nx = 15, 25
        metar_max, metar_dlat, metar_dlon = 56, 2.2, 3.2
    elif ref_span > 35.0:
        barb_ny, barb_nx = 14, 20
        metar_max, metar_dlat, metar_dlon = 52, 1.3, 1.8
    elif zoom >= 8.5 or ref_span < 5.0:
        barb_ny, barb_nx = 11, 13
        metar_max, metar_dlat, metar_dlon = 60, 0.08, 0.10
    elif zoom >= 6.5 or ref_span < 12.0:
        barb_ny, barb_nx = 11, 13
        metar_max, metar_dlat, metar_dlon = 60, 0.25, 0.35
    else:
        barb_ny, barb_nx = 12, 16
        metar_max, metar_dlat, metar_dlon = 48, 0.65, 0.90

    return barb_ny, barb_nx, metar_max, metar_dlat, metar_dlon


async def get_synoptic_viewport(
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    zoom: float = 6.0,
    fhr: int = 0,
    client: httpx.AsyncClient | None = None,
    qth_lat: float | None = None,
    qth_lon: float | None = None,
    model: str = "auto",
    grid_only: bool = False,
) -> dict[str, Any]:
    """Select a cached NOAA regional or global analysis, with Open-Meteo as a last resort."""
    if lat_max < lat_min:
        lat_min, lat_max = lat_max, lat_min
    if lon_max < lon_min:
        if (lon_min - lon_max) > 180.0:
            lon_max += 360.0
        else:
            lon_min, lon_max = lon_max, lon_min

    fhr_norm = gfs_global.normalize_fhr(fhr)
    raw_lat_span = max(0.0, lat_max - lat_min)
    raw_lon_span = max(0.0, lon_max - lon_min)
    step_hpa = _choose_isobar_step(raw_lat_span, raw_lon_span)
    c_lat = 0.5 * (lat_min + lat_max)
    c_lon = 0.5 * (lon_min + lon_max)
    c_lon_norm = ((c_lon + 180.0) % 360.0) - 180.0
    ref_span = max(raw_lat_span, raw_lon_span)
    derive_fronts = 6.0 <= ref_span <= 85.0

    pt_lat = qth_lat if qth_lat is not None and qth_lon is not None else c_lat
    pt_lon = qth_lon if qth_lat is not None and qth_lon is not None else c_lon_norm

    # Local GRIB2 engines share the same viewport and forecast-hour contract.
    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=14.0, headers=HEADERS)
    try:
        if USE_GLOBAL_GFS:
            g_lat_span = max(0.6, min(156.0, raw_lat_span))
            g_lon_span = max(0.6, min(350.0, raw_lon_span))
            g_pad_lat = min(6.0, g_lat_span * 0.08)
            g_pad_lon = min(10.0, g_lon_span * 0.08)
            g_lat_min = max(-80.0, c_lat - 0.5 * g_lat_span - g_pad_lat)
            g_lat_max = min(80.0, c_lat + 0.5 * g_lat_span + g_pad_lat)
            g_lon_min = c_lon - 0.5 * g_lon_span - g_pad_lon
            g_lon_max = c_lon + 0.5 * g_lon_span + g_pad_lon

            barb_ny, barb_nx, metar_max, metar_dlat, metar_dlon = viewport_density(ref_span, zoom)
            overlays = (_empty_rainviewer(), []) if grid_only else None
            hrrr_warming = False
            regional = model in ("hrrr", "rrfs")
            auto_region = (model == "auto" and zoom >= 7.5 and
                           hrrr_conus.is_conus_viewport(lat_min, lat_max, lon_min, lon_max))
            intersects = (lat_min < hrrr_conus.GRID_LAT_MAX and lat_max > hrrr_conus.GRID_LAT_MIN
                          and lon_min < hrrr_conus.GRID_LON_MAX and lon_max > hrrr_conus.GRID_LON_MIN)
            if USE_CONUS_HRRR and fhr in hrrr_conus.AVAILABLE_FHRS and intersects and (regional or auto_region):
                selected = model
                if model == "rrfs":
                    state = await rrfs_conus.ensure_rrfs_conus(client, fhr)
                elif model == "hrrr":
                    state = await hrrr_conus.ensure_hrrr_conus(client, fhr=fhr)
                else:
                    # Prefer the newest local regional run. Auto refreshes
                    # HRRR in the background and never downloads both grids.
                    hr = await hrrr_conus.get_cached_hrrr(fhr)
                    rr = await rrfs_conus.get_cached_rrfs(fhr)
                    if rr and (not hr or rr["cycle_id"] > hr["cycle_id"]):
                        selected, state = "rrfs", rr
                    else:
                        selected, state = "hrrr", hr
                    hrrr_warming = hrrr_conus.trigger_hrrr_warmup(client, fhr) and state is None
                if state is not None:
                    sl = hrrr_conus.slice_hrrr_region(
                        state, lat_min=g_lat_min, lat_max=g_lat_max, lon_min=g_lon_min,
                        lon_max=g_lon_max, barb_ny=barb_ny, barb_nx=barb_nx,
                    )
                    if sl is not None:
                        label = selected.upper()
                        return await _build_from_gridded_slice(
                            sl, center_lat=c_lat, center_lon=c_lon_norm,
                            lat_min=sl["contour_lats"][0], lat_max=sl["contour_lats"][-1],
                            lon_min=sl["contour_lons"][0], lon_max=sl["contour_lons"][-1],
                            step_hpa=step_hpa, metar_max=metar_max, metar_dlat=metar_dlat,
                            metar_dlon=metar_dlon, metar_prefix="vmetar",
                            fronts=_model_fronts(state, True, g_lat_min, g_lat_max, g_lon_min, g_lon_max),
                            include_live_metars=(fhr == 0), client=client, overlays=overlays,
                            data_source=f"NOAA {label} 3km ({sl['cycle_short']})",
                            model_tier=f"{label} 3km",
                            grid_resolution=f"0.05° {label} 3km · CONUS only",
                            qth_forecast=hrrr_conus.sample_hrrr_point(state, pt_lat, pt_lon, label),
                            extra_fields={
                                f"{selected}_cycle": sl["cycle_label"],
                                f"{selected}_cycle_short": sl["cycle_short"],
                                f"{selected}_available_fhrs": list(hrrr_conus.AVAILABLE_FHRS),
                                f"{selected}_cached_fhrs": (hrrr_conus.get_cached_fhrs() if selected == "hrrr"
                                                            else rrfs_conus.get_cached_fhrs(state)),
                            },
                        )

            gfs_state = await gfs_global.ensure_global_gfs(client, fhr=fhr_norm)
            if gfs_state is not None:
                return await _build_from_gfs_global(
                    gfs_state,
                    center_lat=c_lat,
                    center_lon=c_lon_norm,
                    lat_min=g_lat_min,
                    lat_max=g_lat_max,
                    lon_min=g_lon_min,
                    lon_max=g_lon_max,
                    barb_ny=barb_ny,
                    barb_nx=barb_nx,
                    step_hpa=step_hpa,
                    metar_max=metar_max,
                    metar_dlat=metar_dlat,
                    metar_dlon=metar_dlon,
                    metar_prefix="vmetar",
                    include_live_metars=(fhr_norm == 0),
                    client=client,
                    qth_lat=pt_lat,
                    qth_lon=pt_lon,
                    hrrr_warming=hrrr_warming, overlays=overlays,
                )

        # Open-Meteo fallback path (clamped to regional spans to respect batch budgets)
        lat_span = max(0.6, min(60.0, raw_lat_span))
        lon_span = max(0.6, min(90.0, raw_lon_span))
        pad_lat = lat_span * 0.08
        pad_lon = lon_span * 0.08
        q_lat_min = max(-78.0, c_lat - 0.5 * lat_span - pad_lat)
        q_lat_max = min(78.0, c_lat + 0.5 * lat_span + pad_lat)
        q_lon_min = c_lon - 0.5 * lon_span - pad_lon
        q_lon_max = c_lon + 0.5 * lon_span + pad_lon

        if (q_lat_max - q_lat_min) < 0.6:
            q_lat_min = max(-78.0, c_lat - 0.3)
            q_lat_max = min(78.0, c_lat + 0.3)

        quant = 1.0 if ref_span > 16.0 else 0.5 if ref_span >= 6.0 else 0.2 if ref_span >= 2.0 else 0.1

        def _q(val: float) -> float:
            return round(round(val / quant) * quant, 2)

        cache_key = f"synvp:{_q(q_lat_min)}:{_q(q_lat_max)}:{_q(q_lon_min)}:{_q(q_lon_max)}:{step_hpa}"
        cached = _cache_get(cache_key, 360.0)
        if cached is not None:
            return {**cached, "grayline": grayline_terminator()}

        if zoom >= 8.5 or ref_span < 5.0:
            metar_max, metar_dlat, metar_dlon = 60, 0.08, 0.10
        elif zoom >= 6.5 or ref_span < 12.0:
            metar_max, metar_dlat, metar_dlon = 60, 0.25, 0.35
        else:
            metar_max, metar_dlat, metar_dlon = 48, 0.65, 0.90

        # Check Open-Meteo 60s coord budget & 429 cooldown before hammering upstream
        recent_coords = _om_recent_coords()
        best_cached = _find_best_cached_grid(q_lat_min, q_lat_max, q_lon_min, q_lon_max)
        if (_om_in_cooldown() or recent_coords >= 500) and best_cached is not None:
            rv_res, metar_res = await asyncio.gather(
                fetch_rainviewer_manifest(client),
                fetch_bbox_metars(
                    q_lat_min,
                    q_lon_min,
                    q_lat_max,
                    q_lon_max,
                    client,
                    max_stations=metar_max,
                    min_dlat=metar_dlat,
                    min_dlon=metar_dlon,
                    cache_prefix="vmetar",
                ),
                return_exceptions=True,
            )
            rv_p = rv_res if isinstance(rv_res, dict) else _empty_rainviewer()
            mp = metar_res if isinstance(metar_res, list) else []
            return _slice_cached_synoptic(
                best_cached,
                center_lat=c_lat,
                center_lon=((c_lon + 180.0) % 360.0) - 180.0,
                lat_min=q_lat_min,
                lat_max=q_lat_max,
                lon_min=q_lon_min,
                lon_max=q_lon_max,
                step_hpa=step_hpa,
                derive_fronts=derive_fronts,
                rv_payload=rv_p,
                metar_pins=mp,
            )

        # Adaptive mesoscale resolution: 9x11 (99 pts, 1 batch) normally, 7x9 (63 pts) when budget tight
        vp_ny, vp_nx = (7, 9) if recent_coords >= 360 else (9, 11)
        out, all_ok, hit_rate_limit = await _build_synoptic_payload(
            center_lat=c_lat,
            center_lon=((c_lon + 180.0) % 360.0) - 180.0,
            lat_min=q_lat_min,
            lat_max=q_lat_max,
            lon_min=q_lon_min,
            lon_max=q_lon_max,
            ny=vp_ny,
            nx=vp_nx,
            step_hpa=step_hpa,
            metar_max=metar_max,
            metar_dlat=metar_dlat,
            metar_dlon=metar_dlon,
            metar_prefix="vmetar",
            num_batches=1,
            upsample_factor=2,
            derive_fronts=derive_fronts,
            client=client,
        )
        if all_ok:
            _cache_set(cache_key, out)
            return out

        stale = _cache_get_stale(cache_key)
        if stale is not None:
            return _merge_stale_synoptic(stale, out)

        # Fallback to local re-contouring from best overlapping cached grid (ZERO Open-Meteo cost!)
        if best_cached is not None:
            return _slice_cached_synoptic(
                best_cached,
                center_lat=c_lat,
                center_lon=((c_lon + 180.0) % 360.0) - 180.0,
                lat_min=q_lat_min,
                lat_max=q_lat_max,
                lon_min=q_lon_min,
                lon_max=q_lon_max,
                step_hpa=step_hpa,
                derive_fronts=derive_fronts,
                rv_payload=out["rainviewer"],
                metar_pins=out["metar_pins"],
            )

        if hit_rate_limit:
            # Cold-start 429 with no overlapping cached grid yet: try one tiny 5x7 single-batch grid
            lite_out, lite_ok, _ = await _build_synoptic_payload(
                center_lat=c_lat,
                center_lon=((c_lon + 180.0) % 360.0) - 180.0,
                lat_min=q_lat_min,
                lat_max=q_lat_max,
                lon_min=q_lon_min,
                lon_max=q_lon_max,
                ny=5,
                nx=7,
                step_hpa=step_hpa,
                metar_max=metar_max,
                metar_dlat=metar_dlat,
                metar_dlon=metar_dlon,
                metar_prefix="vmetar",
                num_batches=1,
                upsample_factor=2,
                derive_fronts=derive_fronts,
                client=client,
                cached_rv=out["rainviewer"],
                cached_metars=out["metar_pins"],
            )
            if lite_ok:
                _cache_set(cache_key, lite_out, age_offset_s=240.0)
                return lite_out
        return out
    finally:
        if close_client:
            await client.aclose()
