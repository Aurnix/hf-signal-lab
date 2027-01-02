"""NOAA GFS 0.25° Global GRIB2 surface-grid downloader, disk cache, and instant local viewport slicer.

Pulls only the 4 surface fields (PRMSL, TMP 2m, UGRD 10m, VGRD 10m — ~3.7 MB total per forecast hour)
via HTTP 206 byte-range requests from AWS Open Data (`noaa-gfs-bdp-pds.s3.amazonaws.com`, zero API key,
zero rate limits), decodes into a global 721x1440 float32 grid (lat -90..+90 ascending, lon -180..+179.75),
caches on disk in `~/.hf-signal-lab/gfs_cache/`, and slices any viewport on Earth locally in <15 ms.
Supports forecast hours f000, f006, f012, f018, f024, f036, f048, f072 for live forecast scrubbing!
"""
from __future__ import annotations

import asyncio
import math
import os
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import numpy as np

from .forecast_cache import trim_cache
from .weather import c_to_f, compass_dir, hpa_to_inhg

try:
    import eccodes  # type: ignore
except Exception:  # pragma: no cover - optional runtime fallback
    eccodes = None  # type: ignore

GFS_S3_BASE = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"
GFS_CACHE_DIR = Path.home() / ".hf-signal-lab" / "gfs_cache"
HEADERS = {"User-Agent": "Aurnix-Skywave/1.0"}

AVAILABLE_FHRS: tuple[int, ...] = (0, 6, 12, 18, 24, 36, 48, 72)

# Exact .idx field tokens -> internal key
TARGET_FIELDS: dict[str, str] = {
    ":PRMSL:mean sea level:": "prmsl",
    ":TMP:2 m above ground:": "tmp2m",
    ":UGRD:10 m above ground:": "u10",
    ":VGRD:10 m above ground:": "v10",
}

_GFS_STATES: dict[int, dict[str, Any]] = {}
_ACTIVE_CYCLE: tuple[str, int] | None = None  # (ymd, cyc)
_ANALYSIS_INDEX: tuple[str, dict[str, tuple[int, int | None]]] | None = None
_LAST_CYCLE_CHECK: float = 0.0
_GFS_LOCKS: dict[int, asyncio.Lock] = {}
_DISCOVERY_LOCK: asyncio.Lock | None = None
_CHECK_INTERVAL_S = 1800.0  # Re-check S3 for a newer 6-hour GFS cycle every 30 min
_MAX_CACHE_FILES = 16


def normalize_fhr(fhr: int) -> int:
    """Snap any requested forecast hour to the nearest supported GFS scrubber step."""
    return min(AVAILABLE_FHRS, key=lambda h: abs(h - int(fhr)))


def _get_fhr_lock(fhr: int) -> asyncio.Lock:
    lock = _GFS_LOCKS.get(fhr)
    if lock is None:
        lock = asyncio.Lock()
        _GFS_LOCKS[fhr] = lock
    return lock


def _get_discovery_lock() -> asyncio.Lock:
    global _DISCOVERY_LOCK
    if _DISCOVERY_LOCK is None:
        _DISCOVERY_LOCK = asyncio.Lock()
    return _DISCOVERY_LOCK


def is_grib_decoder_available() -> bool:
    return eccodes is not None


def _valid_time_iso(ymd: str, cyc: int, fhr: int) -> str:
    dt = datetime.strptime(f"{ymd}{cyc:02d}", "%Y%m%d%H").replace(tzinfo=timezone.utc)
    return (dt + timedelta(hours=fhr)).isoformat()


def _parse_idx_ranges(idx_text: str) -> dict[str, tuple[int, int | None]]:
    """Parse NOAA .idx file into byte ranges (start, end_inclusive_or_None) for our 4 target fields."""
    lines = [ln.strip() for ln in idx_text.splitlines() if ln.strip()]
    ranges: dict[str, tuple[int, int | None]] = {}
    for i, line in enumerate(lines):
        for token, key in TARGET_FIELDS.items():
            if key in ranges:
                continue
            if token in line:
                parts = line.split(":")
                if len(parts) < 2:
                    continue
                try:
                    start = int(parts[1])
                except ValueError:
                    continue
                end: int | None = None
                if i + 1 < len(lines):
                    nxt = lines[i + 1].split(":")
                    if len(nxt) >= 2:
                        try:
                            end = int(nxt[1]) - 1
                        except ValueError:
                            end = None
                ranges[key] = (start, end)
    return ranges


def _decode_grib2_message(raw_bytes: bytes) -> np.ndarray:
    """Decode a single GRIB2 message into a float32 (721, 1440) array oriented lat=-90..+90, lon=-180..+179.75."""
    if eccodes is None:
        raise RuntimeError("eccodes is not installed")
    gid = eccodes.codes_new_from_message(raw_bytes)
    try:
        ni = int(eccodes.codes_get(gid, "Ni"))
        nj = int(eccodes.codes_get(gid, "Nj"))
        lat0 = float(eccodes.codes_get(gid, "latitudeOfFirstGridPointInDegrees"))
        lat1 = float(eccodes.codes_get(gid, "latitudeOfLastGridPointInDegrees"))
        lon0 = float(eccodes.codes_get(gid, "longitudeOfFirstGridPointInDegrees"))
        vals = np.asarray(eccodes.codes_get_values(gid), dtype=np.float32).reshape((nj, ni))
    finally:
        eccodes.codes_release(gid)

    if lat0 > lat1:
        vals = vals[::-1, :]

    if -1.0 <= lon0 <= 1.0 and ni % 2 == 0:
        vals = np.roll(vals, shift=ni // 2, axis=1)

    return np.ascontiguousarray(vals, dtype=np.float32)


def _cycle_cache_path(ymd: str, cyc: int, fhr: int = 0) -> Path:
    return GFS_CACHE_DIR / f"gfs_{ymd}_{cyc:02d}z_f{fhr:03d}.npz"


def _save_npz_atomic(path: Path, state: dict[str, Any]) -> None:
    GFS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".gfs_", suffix=".npz", dir=str(GFS_CACHE_DIR))
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        np.savez_compressed(
            tmp_path,
            prmsl=state["prmsl"],
            tmp2m=state["tmp2m"],
            u10=state["u10"],
            v10=state["v10"],
            cycle_ymd=np.array(state["cycle_ymd"]),
            cycle_hour=np.array(state["cycle_hour"], dtype=np.int32),
            fhr=np.array(state["fhr"], dtype=np.int32),
            fetched_at=np.array(state["fetched_at"]),
        )
        os.replace(str(tmp_path), str(path))
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise

    trim_cache(GFS_CACHE_DIR, "gfs", AVAILABLE_FHRS, _MAX_CACHE_FILES)


def _load_npz(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    try:
        with np.load(path, allow_pickle=False) as d:
            prmsl = np.asarray(d["prmsl"], dtype=np.float32)
            tmp2m = np.asarray(d["tmp2m"], dtype=np.float32)
            u10 = np.asarray(d["u10"], dtype=np.float32)
            v10 = np.asarray(d["v10"], dtype=np.float32)
            ymd = str(d["cycle_ymd"].item())
            cyc = int(d["cycle_hour"].item())
            fhr = int(d["fhr"].item())
            fetched_at = str(d["fetched_at"].item())
        return {
            "cycle_id": f"{ymd}_{cyc:02d}z_f{fhr:03d}",
            "cycle_label": f"{ymd[:4]}-{ymd[4:6]}-{ymd[6:8]} {cyc:02d}Z",
            "cycle_short": f"{cyc:02d}Z",
            "cycle_ymd": ymd,
            "cycle_hour": cyc,
            "fhr": fhr,
            "valid_time": _valid_time_iso(ymd, cyc, fhr),
            "fetched_at": fetched_at,
            "loaded_at": time.monotonic(),
            "cache_path": str(path),
            "prmsl": prmsl,
            "tmp2m": tmp2m,
            "u10": u10,
            "v10": v10,
        }
    except Exception:
        return None


def _load_newest_disk_cache(fhr: int = 0) -> dict[str, Any] | None:
    if not GFS_CACHE_DIR.exists():
        return None
    files = sorted(
        GFS_CACHE_DIR.glob(f"gfs_*_f{fhr:03d}.npz"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for f in files:
        loaded = _load_npz(f)
        if loaded is not None:
            return loaded
    return None


def get_cached_fhrs() -> list[int]:
    """Return sorted list of forecast hours currently cached in RAM or on disk for the active cycle."""
    found = set(_GFS_STATES.keys())
    if _ACTIVE_CYCLE is not None and GFS_CACHE_DIR.exists():
        ymd, cyc = _ACTIVE_CYCLE
        for h in AVAILABLE_FHRS:
            if _cycle_cache_path(ymd, cyc, h).exists():
                found.add(h)
    return sorted(h for h in found if h in AVAILABLE_FHRS)


async def _ensure_active_cycle(
    client: httpx.AsyncClient, force_refresh: bool = False
) -> tuple[str, int] | None:
    """Discover the latest published NOAA GFS 0.25° cycle (cached for 30 min)."""
    global _ACTIVE_CYCLE, _LAST_CYCLE_CHECK, _ANALYSIS_INDEX
    now = time.monotonic()
    if _ACTIVE_CYCLE is not None and not force_refresh and (now - _LAST_CYCLE_CHECK) < _CHECK_INTERVAL_S:
        return _ACTIVE_CYCLE

    async with _get_discovery_lock():
        now = time.monotonic()
        if _ACTIVE_CYCLE is not None and not force_refresh and (now - _LAST_CYCLE_CHECK) < _CHECK_INTERVAL_S:
            return _ACTIVE_CYCLE

        _ANALYSIS_INDEX = None
        utc_now = datetime.now(timezone.utc)
        for back_h in range(0, 36, 6):
            t = utc_now - timedelta(hours=back_h)
            cyc = (t.hour // 6) * 6
            ymd = t.strftime("%Y%m%d")
            # An exact analysis on disk also confirms that run exists. Probe
            # only newer candidates, even on the first request after restart.
            path = _cycle_cache_path(ymd, cyc)
            if not force_refresh and path.exists():
                if _ACTIVE_CYCLE == (ymd, cyc) and 0 in _GFS_STATES:
                    _LAST_CYCLE_CHECK = time.monotonic()
                    return _ACTIVE_CYCLE
                disk = await asyncio.to_thread(_load_npz, path)
                if disk and disk["cycle_id"] == f"{ymd}_{cyc:02d}z_f000":
                    if _ACTIVE_CYCLE != (ymd, cyc):
                        _GFS_STATES.clear()
                    _ACTIVE_CYCLE = (ymd, cyc)
                    _GFS_STATES[0] = disk
                    _LAST_CYCLE_CHECK = time.monotonic()
                    return _ACTIVE_CYCLE
            idx_url = f"{GFS_S3_BASE}/gfs.{ymd}/{cyc:02d}/atmos/gfs.t{cyc:02d}z.pgrb2.0p25.f000.idx"
            try:
                r = await client.get(idx_url, timeout=8.0)
                ranges = _parse_idx_ranges(r.text) if r.status_code == 200 else {}
                if len(ranges) == len(TARGET_FIELDS):
                    # Discovery already fetched the complete f000 byte index.
                    _ANALYSIS_INDEX = (idx_url, ranges)
                    if _ACTIVE_CYCLE != (ymd, cyc):
                        _GFS_STATES.clear()
                    _ACTIVE_CYCLE = (ymd, cyc)
                    _LAST_CYCLE_CHECK = time.monotonic()
                    return _ACTIVE_CYCLE
            except Exception:
                continue

        _LAST_CYCLE_CHECK = time.monotonic()
        # Offline fallback: infer cycle from newest f000 on disk
        if _ACTIVE_CYCLE is None:
            disk = await asyncio.to_thread(_load_newest_disk_cache, 0)
            if disk is not None:
                _ACTIVE_CYCLE = (disk["cycle_ymd"], disk["cycle_hour"])
                _GFS_STATES[0] = disk
        return _ACTIVE_CYCLE


async def ensure_global_gfs(
    client: httpx.AsyncClient | None = None,
    *,
    fhr: int = 0,
    force_refresh: bool = False,
    stage_cycle: tuple[str, int] | None = None,
) -> dict[str, Any] | None:
    """Load a GFS grid, or stage a specific cycle to disk without changing the live view."""
    if eccodes is None:
        return None
    fhr = normalize_fhr(fhr)

    # Fast path: already in RAM for current cycle
    now = time.monotonic()
    existing = _GFS_STATES.get(fhr)
    if (
        existing is not None
        and stage_cycle is None
        and not force_refresh
        and (now - _LAST_CYCLE_CHECK) < _CHECK_INTERVAL_S
    ):
        return existing

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=20.0, headers=HEADERS)
    try:
        cycle = stage_cycle or await _ensure_active_cycle(client, force_refresh=force_refresh)
        if cycle is None:
            return _GFS_STATES.get(fhr) or await asyncio.to_thread(_load_newest_disk_cache, fhr)
        ymd, cyc = cycle

        async with _get_fhr_lock(fhr):
            cycle_id = f"{ymd}_{cyc:02d}z_f{fhr:03d}"
            cur = _GFS_STATES.get(fhr)
            if stage_cycle is None and cur is not None and cur.get("cycle_id") == cycle_id and not force_refresh:
                return cur

            cache_path = _cycle_cache_path(ymd, cyc, fhr)
            if not force_refresh and cache_path.exists():
                disk_loaded = await asyncio.to_thread(_load_npz, cache_path)
                if disk_loaded is not None and disk_loaded["cycle_id"] == cycle_id:
                    if stage_cycle is None and _ACTIVE_CYCLE == cycle:
                        _GFS_STATES[fhr] = disk_loaded
                    return disk_loaded

            if stage_cycle is not None and cur is not None and cur.get("cycle_id") == cycle_id:
                await asyncio.to_thread(_save_npz_atomic, cache_path, cur)
                return cur

            grib_url = f"{GFS_S3_BASE}/gfs.{ymd}/{cyc:02d}/atmos/gfs.t{cyc:02d}z.pgrb2.0p25.f{fhr:03d}"
            idx_url = f"{grib_url}.idx"
            if _ANALYSIS_INDEX and _ANALYSIS_INDEX[0] == idx_url and not stage_cycle:
                ranges = _ANALYSIS_INDEX[1]
            else:
                idx_resp = await client.get(idx_url, timeout=10.0)
                ranges = _parse_idx_ranges(idx_resp.text) if idx_resp.status_code == 200 else {}
            if len(ranges) != len(TARGET_FIELDS):
                return None if stage_cycle else cur or await asyncio.to_thread(_load_newest_disk_cache, fhr)

            async def fetch_range(key: str, rng: tuple[int, int | None]) -> tuple[str, bytes]:
                start, end = rng
                hdr = {"Range": f"bytes={start}-{end}" if end is not None else f"bytes={start}-"}
                resp = await client.get(grib_url, headers=hdr, timeout=20.0)
                if resp.status_code not in (200, 206):
                    raise RuntimeError(f"GFS range fetch failed for {key}: HTTP {resp.status_code}")
                return key, resp.content

            fetched = await asyncio.gather(*(fetch_range(k, r) for k, r in ranges.items()))
            raw_map = dict(fetched)

            def _decode_all() -> dict[str, np.ndarray]:
                return {
                    "prmsl": _decode_grib2_message(raw_map["prmsl"]) / np.float32(100.0),
                    "tmp2m": _decode_grib2_message(raw_map["tmp2m"]) - np.float32(273.15),
                    "u10": _decode_grib2_message(raw_map["u10"]) * np.float32(1.9438445),
                    "v10": _decode_grib2_message(raw_map["v10"]) * np.float32(1.9438445),
                }

            decoded = await asyncio.to_thread(_decode_all)
            state: dict[str, Any] = {
                "cycle_id": cycle_id,
                "cycle_label": f"{ymd[:4]}-{ymd[4:6]}-{ymd[6:8]} {cyc:02d}Z",
                "cycle_short": f"{cyc:02d}Z",
                "cycle_ymd": ymd,
                "cycle_hour": cyc,
                "fhr": fhr,
                "valid_time": _valid_time_iso(ymd, cyc, fhr),
                "fetched_at": datetime.now(timezone.utc).isoformat(),
                "loaded_at": time.monotonic(),
                "cache_path": str(cache_path),
                **decoded,
            }
            try:
                await asyncio.to_thread(_save_npz_atomic, cache_path, state)
            except Exception:
                if stage_cycle is not None:
                    return None
            if stage_cycle is None:
                _GFS_STATES[fhr] = state
            return state
    except Exception:
        return None if stage_cycle else _GFS_STATES.get(fhr) or await asyncio.to_thread(_load_newest_disk_cache, fhr)
    finally:
        if close_client:
            await client.aclose()


def _sample_global_bilinear(
    arr: np.ndarray, target_lats: np.ndarray, target_lons: np.ndarray
) -> np.ndarray:
    """Vectorized bilinear interpolation on the global (721, 1440) 0.25° grid with longitude wrap."""
    nj, ni = arr.shape
    fy = np.clip((target_lats + 90.0) * 4.0, 0.0, nj - 1.0001)
    y0 = np.floor(fy).astype(np.int32)
    y1 = np.minimum(y0 + 1, nj - 1)
    ty = (fy - y0)[:, None]

    lon_wrapped = ((target_lons + 180.0) % 360.0) * 4.0
    x0 = np.floor(lon_wrapped).astype(np.int32) % ni
    x1 = (x0 + 1) % ni
    tx = (lon_wrapped - np.floor(lon_wrapped))[None, :]

    v00 = arr[y0[:, None], x0[None, :]]
    v10 = arr[y0[:, None], x1[None, :]]
    v01 = arr[y1[:, None], x0[None, :]]
    v11 = arr[y1[:, None], x1[None, :]]

    bot = v00 * (1.0 - tx) + v10 * tx
    top = v01 * (1.0 - tx) + v11 * tx
    return (bot * (1.0 - ty) + top * ty).astype(np.float32)


def _gaussian_smooth_3x3(grid: np.ndarray, passes: int = 1) -> np.ndarray:
    """Light 3x3 binomial filter for smooth meteorological isobars without distorting pressure centers."""
    out = grid.astype(np.float64, copy=True)
    for _ in range(passes):
        p = np.pad(out, 1, mode="edge")
        out = (
            4.0 * p[1:-1, 1:-1]
            + 2.0 * (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:])
            + (p[:-2, :-2] + p[:-2, 2:] + p[2:, :-2] + p[2:, 2:])
        ) / 16.0
    return out


def sample_gfs_point(state: dict[str, Any], lat: float, lon: float) -> dict[str, Any]:
    """Bilinearly interpolate surface telemetry at a single (lat, lon) point from the GFS grid."""
    lat_c = max(-90.0, min(90.0, float(lat)))
    lon_c = ((float(lon) + 180.0) % 360.0) - 180.0
    t_lat = np.array([lat_c], dtype=np.float64)
    t_lon = np.array([lon_c], dtype=np.float64)

    p_hpa = float(_sample_global_bilinear(state["prmsl"], t_lat, t_lon)[0, 0])
    t_c = float(_sample_global_bilinear(state["tmp2m"], t_lat, t_lon)[0, 0])
    u_kt = float(_sample_global_bilinear(state["u10"], t_lat, t_lon)[0, 0])
    v_kt = float(_sample_global_bilinear(state["v10"], t_lat, t_lon)[0, 0])

    wind_kt_raw = math.hypot(u_kt, v_kt)
    if wind_kt_raw > 0.1:
        wdir = round((math.degrees(math.atan2(-u_kt, -v_kt)) + 360.0) % 360.0, 0) % 360.0
        wcard = compass_dir(wdir)
    else:
        wdir = 0.0
        wcard = "CALM"

    cycle_short = state.get("cycle_short") or ""
    source = f"GFS 0.25° ({cycle_short})" if cycle_short else "GFS 0.25°"
    return {
        "lat": round(lat_c, 4),
        "lon": round(lon_c, 4),
        "pressure_hpa": round(p_hpa, 1),
        "pressure_inhg": hpa_to_inhg(p_hpa),
        "temp_c": round(t_c, 1),
        "temp_f": c_to_f(t_c),
        "wind_kt": round(wind_kt_raw, 1),
        "wind_kmh": round(wind_kt_raw * 1.852, 1),
        "wind_dir_deg": wdir,
        "wind_dir_card": wcard,
        "valid_time": state.get("valid_time") or state.get("fetched_at") or "",
        "fhr": int(state.get("fhr", 0)),
        "source": source,
    }


def slice_gfs_region(
    state: dict[str, Any],
    *,
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    barb_ny: int = 13,
    barb_nx: int = 17,
    contour_max_dim: int = 56,
) -> dict[str, Any]:
    """Extract high-res contour field + wind-barb field locally from the in-memory global 0.25° grid."""
    lat_min = max(-85.0, min(85.0, lat_min))
    lat_max = max(-85.0, min(85.0, lat_max))
    if lat_max <= lat_min:
        lat_max = min(85.0, lat_min + 0.5)
    if lon_max <= lon_min:
        lon_max = lon_min + 0.5

    lat_span = lat_max - lat_min
    lon_span = lon_max - lon_min

    # Choose contour mesh size proportional to native 0.25° GFS grid (up to 56x76 for hemispheric views)
    native_ny = max(21, min(contour_max_dim, int(round(lat_span * 4.0)) + 1))
    native_nx = max(25, min(contour_max_dim + 20, int(round(lon_span * 4.0)) + 1))
    c_lats = np.linspace(lat_min, lat_max, native_ny, dtype=np.float64)
    c_lons = np.linspace(lon_min, lon_max, native_nx, dtype=np.float64)

    p_contour = _sample_global_bilinear(state["prmsl"], c_lats, c_lons)
    smooth_passes = 2 if max(lat_span, lon_span) >= 12.0 else 1
    p_contour_smooth = _gaussian_smooth_3x3(p_contour, passes=smooth_passes)

    b_lats = np.linspace(lat_min, lat_max, barb_ny, dtype=np.float64)
    b_lons = np.linspace(lon_min, lon_max, barb_nx, dtype=np.float64)

    p_barb = _sample_global_bilinear(state["prmsl"], b_lats, b_lons)
    t_barb = _sample_global_bilinear(state["tmp2m"], b_lats, b_lons)
    u_barb = _sample_global_bilinear(state["u10"], b_lats, b_lons)
    v_barb = _sample_global_bilinear(state["v10"], b_lats, b_lons)

    native_pts_in_box = max(
        1,
        (int(math.ceil(lat_span * 4.0)) + 1) * (int(math.ceil(lon_span * 4.0)) + 1),
    )

    return {
        "cycle_label": state["cycle_label"],
        "cycle_short": state["cycle_short"],
        "fhr": int(state.get("fhr", 0)),
        "valid_time": state.get("valid_time") or state["fetched_at"],
        "fetched_at": state["fetched_at"],
        "native_points": native_pts_in_box,
        "contour_lats": [round(float(x), 4) for x in c_lats],
        "contour_lons": [round(float(x), 4) for x in c_lons],
        "contour_pressure": p_contour_smooth.tolist(),
        "barb_lats": [round(float(x), 4) for x in b_lats],
        "barb_lons": [round(float(x), 4) for x in b_lons],
        "barb_pressure": p_barb.tolist(),
        "barb_temp": t_barb.tolist(),
        "barb_u": u_barb.tolist(),
        "barb_v": v_barb.tolist(),
    }


def get_gfs_status() -> dict[str, Any]:
    base = _GFS_STATES.get(0) or (next(iter(_GFS_STATES.values())) if _GFS_STATES else None)
    if base is None:
        return {
            "loaded": False,
            "decoder_available": is_grib_decoder_available(),
            "cache_dir": str(GFS_CACHE_DIR),
            "available_fhrs": list(AVAILABLE_FHRS),
            "cached_fhrs": [],
        }
    return {
        "loaded": True,
        "decoder_available": True,
        "cycle_id": base["cycle_id"],
        "cycle_label": base["cycle_label"],
        "fetched_at": base["fetched_at"],
        "shape": list(base["prmsl"].shape),
        "global_points": int(base["prmsl"].size),
        "cache_path": base["cache_path"],
        "available_fhrs": list(AVAILABLE_FHRS),
        "cached_fhrs": get_cached_fhrs(),
    }
