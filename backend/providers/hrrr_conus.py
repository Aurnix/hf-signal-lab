"""NOAA HRRR 3 km CONUS GRIB2 surface-grid downloader, disk cache, and fast local viewport slicer.

Pulls the 4 surface fields (MSLMA/PRMSL, TMP 2m, UGRD 10m, VGRD 10m — ~6.6 MB per forecast hour)
via HTTP 206 byte-range requests from AWS Open Data (`noaa-hrrr-bdp-pds.s3.amazonaws.com`),
rotates Lambert Conformal grid-relative winds to Earth-relative coordinates, bin-averages onto a
regular 0.05° CONUS lat/lon grid (21.0..53.0 x -130.0..-64.0, 641x1321 float32 — 5x sharper than
GFS 0.25°), caches atomically in `~/.hf-signal-lab/hrrr_cache/` (max 6 `.npz` files), and slices
any CONUS viewport non-blockingly. Supports forecast hours (0, 6, 12, 18).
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

HRRR_S3_BASE = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com"
HRRR_CACHE_DIR = Path.home() / ".hf-signal-lab" / "hrrr_cache"
HEADERS = {"User-Agent": "Aurnix-Skywave/1.0"}

AVAILABLE_FHRS: tuple[int, ...] = (0, 6, 12, 18)

# Regular 0.05° CONUS lat/lon target grid (~5 km spacing, 641x1321)
GRID_LAT_MIN = 21.0
GRID_LAT_MAX = 53.0
GRID_LON_MIN = -130.0
GRID_LON_MAX = -64.0
GRID_STEP = 0.05
GRID_NY = int(round((GRID_LAT_MAX - GRID_LAT_MIN) / GRID_STEP)) + 1  # 641
GRID_NX = int(round((GRID_LON_MAX - GRID_LON_MIN) / GRID_STEP)) + 1  # 1321

# Preferred pressure token order: HRRR uses MSLMA; PRMSL is kept as fallback
PRESSURE_TOKENS: tuple[str, ...] = (":MSLMA:mean sea level:", ":PRMSL:mean sea level:")
TARGET_FIELDS: dict[str, str] = {
    ":TMP:2 m above ground:": "tmp2m",
    ":UGRD:10 m above ground:": "u10",
    ":VGRD:10 m above ground:": "v10",
}

_HRRR_STATES: dict[int, dict[str, Any]] = {}
_ACTIVE_CYCLE: tuple[str, int] | None = None  # (ymd, cyc)
_ANALYSIS_INDEX: tuple[str, dict[str, tuple[int, int | None]]] | None = None
_LAST_CYCLE_CHECK: float = 0.0
_HRRR_LOCKS: dict[int, asyncio.Lock] = {}
_DISCOVERY_LOCK: asyncio.Lock | None = None
_WARMUP_TASKS: dict[int, asyncio.Task[Any]] = {}
_FAILED_WARMUP_UNTIL: dict[int, float] = {}
_GEOM_CACHE: dict[tuple[Any, ...], dict[str, Any]] = {}

_CHECK_INTERVAL_S = 900.0  # Re-check S3 for a newer hourly HRRR cycle every 15 min
_DISK_MAX_AGE_S = 6 * 3600.0  # Accept cold-start disk cache up to 6 hours old
_WARMUP_FAIL_COOLDOWN_S = 60.0
_MAX_CACHE_FILES = 6
_MS_TO_KT = np.float32(1.9438445)


def normalize_fhr(fhr: int) -> int:
    """Snap any requested forecast hour to the nearest supported HRRR step (0, 6, 12, 18)."""
    return min(AVAILABLE_FHRS, key=lambda h: abs(h - int(fhr)))


def is_grib_decoder_available() -> bool:
    return eccodes is not None


def is_conus_viewport(lat_min: float, lat_max: float, lon_min: float, lon_max: float) -> bool:
    """Return True when the requested viewport lies cleanly inside HRRR's CONUS domain."""
    if lat_max < lat_min:
        lat_min, lat_max = lat_max, lat_min
    if lon_max < lon_min:
        lon_min, lon_max = lon_max, lon_min
    if lat_max <= lat_min or lon_max <= lon_min:
        return False
    return (
        lat_min >= 23.0
        and lat_max <= 50.5
        and lon_min >= -128.0
        and lon_max <= -65.0
    )


def _get_fhr_lock(fhr: int) -> asyncio.Lock:
    lock = _HRRR_LOCKS.get(fhr)
    if lock is None:
        lock = asyncio.Lock()
        _HRRR_LOCKS[fhr] = lock
    return lock


def _get_discovery_lock() -> asyncio.Lock:
    global _DISCOVERY_LOCK
    if _DISCOVERY_LOCK is None:
        _DISCOVERY_LOCK = asyncio.Lock()
    return _DISCOVERY_LOCK


def _valid_time_iso(ymd: str, cyc: int, fhr: int) -> str:
    dt = datetime.strptime(f"{ymd}{cyc:02d}", "%Y%m%d%H").replace(tzinfo=timezone.utc)
    return (dt + timedelta(hours=fhr)).isoformat()


def _parse_idx_ranges(idx_text: str) -> dict[str, tuple[int, int | None]]:
    """Parse NOAA HRRR .idx file into byte ranges for MSLMA/PRMSL, TMP 2m, UGRD 10m, VGRD 10m."""
    lines = [ln.strip() for ln in idx_text.splitlines() if ln.strip()]
    ranges: dict[str, tuple[int, int | None]] = {}
    prmsl_fallback: tuple[int, int | None] | None = None

    def _extract_range(idx: int) -> tuple[int, int | None] | None:
        parts = lines[idx].split(":")
        if len(parts) < 2:
            return None
        try:
            start = int(parts[1])
        except ValueError:
            return None
        end: int | None = None
        if idx + 1 < len(lines):
            nxt = lines[idx + 1].split(":")
            if len(nxt) >= 2:
                try:
                    end = int(nxt[1]) - 1
                except ValueError:
                    end = None
        return (start, end)

    for i, line in enumerate(lines):
        if "prmsl" not in ranges and PRESSURE_TOKENS[0] in line:
            rng = _extract_range(i)
            if rng is not None:
                ranges["prmsl"] = rng
                continue
        if prmsl_fallback is None and (PRESSURE_TOKENS[1] in line or ":MSLET:mean sea level:" in line):
            prmsl_fallback = _extract_range(i)
            continue
        for token, key in TARGET_FIELDS.items():
            if key in ranges:
                continue
            if token in line:
                rng = _extract_range(i)
                if rng is not None:
                    ranges[key] = rng
                break

    if "prmsl" not in ranges and prmsl_fallback is not None:
        ranges["prmsl"] = prmsl_fallback
    return ranges


def _safe_codes_get(gid: Any, key: str, default: Any = None) -> Any:
    try:
        return eccodes.codes_get(gid, key)
    except Exception:
        return default


def _lambert_cone_constant(latin1_deg: float, latin2_deg: float) -> float:
    lat1 = math.radians(latin1_deg)
    lat2 = math.radians(latin2_deg)
    if abs(latin1_deg - latin2_deg) < 1e-5:
        return math.sin(lat1)
    num = math.log(math.cos(lat1) / math.cos(lat2))
    den = math.log(math.tan(0.25 * math.pi + 0.5 * lat2) / math.tan(0.25 * math.pi + 0.5 * lat1))
    return num / den if abs(den) > 1e-12 else math.sin(lat1)


def _get_or_build_geometry_map(gid: Any) -> dict[str, Any]:
    """Extract and cache HRRR Lambert -> regular 0.05° bin indices and wind rotation factors once."""
    ni = int(eccodes.codes_get(gid, "Ni"))
    nj = int(eccodes.codes_get(gid, "Nj"))
    lat0 = float(_safe_codes_get(gid, "latitudeOfFirstGridPointInDegrees", 0.0))
    lon0 = float(_safe_codes_get(gid, "longitudeOfFirstGridPointInDegrees", 0.0))
    lov = float(_safe_codes_get(gid, "LoVInDegrees", 262.5))
    latin1 = float(_safe_codes_get(gid, "Latin1InDegrees", 38.5))
    latin2 = float(_safe_codes_get(gid, "Latin2InDegrees", latin1))
    uv_rel = int(_safe_codes_get(gid, "uvRelativeToGrid", 0))

    geom_key = (
        nj,
        ni,
        round(lat0, 4),
        round(lon0, 4),
        round(lov, 4),
        round(latin1, 4),
        round(latin2, 4),
        uv_rel,
    )
    cached = _GEOM_CACHE.get(geom_key)
    if cached is not None:
        return cached

    lats = np.asarray(eccodes.codes_get_array(gid, "latitudes"), dtype=np.float64)
    lons = np.asarray(eccodes.codes_get_array(gid, "longitudes"), dtype=np.float64)
    lons = np.where(lons > 180.0, lons - 360.0, lons)

    iy = np.rint((lats - GRID_LAT_MIN) / GRID_STEP).astype(np.int32)
    ix = np.rint((lons - GRID_LON_MIN) / GRID_STEP).astype(np.int32)
    src_mask = (iy >= 0) & (iy < GRID_NY) & (ix >= 0) & (ix < GRID_NX)
    flat_idx = (iy[src_mask] * GRID_NX + ix[src_mask]).astype(np.int32)
    counts = np.bincount(flat_idx, minlength=GRID_NY * GRID_NX).astype(np.float32)

    cos_rot: np.ndarray | None = None
    sin_rot: np.ndarray | None = None
    if uv_rel == 1:
        lov_norm = ((lov + 180.0) % 360.0) - 180.0
        n_cone = _lambert_cone_constant(latin1, latin2)
        dlon = ((lons[src_mask] - lov_norm + 180.0) % 360.0) - 180.0
        angle = np.radians(n_cone * dlon)
        cos_rot = np.cos(angle).astype(np.float32)
        sin_rot = np.sin(angle).astype(np.float32)

    geom = {
        "ni": ni,
        "nj": nj,
        "src_mask": src_mask,
        "flat_idx": flat_idx,
        "counts": counts,
        "uv_rel": uv_rel,
        "cos_rot": cos_rot,
        "sin_rot": sin_rot,
    }
    _GEOM_CACHE[geom_key] = geom
    return geom


def _fill_nan_neighbors(arr: np.ndarray, passes: int = 2) -> np.ndarray:
    """Fill small NaN gaps (e.g. coastal/regrid boundary bins) with average of valid 3x3 neighbors."""
    out = arr.astype(np.float32, copy=True)
    for _ in range(passes):
        missing = ~np.isfinite(out)
        if not missing.any():
            break
        padded = np.pad(out, 1, mode="constant", constant_values=np.nan)
        valid = np.isfinite(padded)
        safe = np.where(valid, padded, 0.0).astype(np.float32)
        wsum = np.zeros_like(out, dtype=np.float32)
        vsum = np.zeros_like(out, dtype=np.float32)
        for dj in (0, 1, 2):
            for di in (0, 1, 2):
                if dj == 1 and di == 1:
                    continue
                weight = 2.0 if (dj == 1 or di == 1) else 1.0
                sl_v = safe[dj : dj + out.shape[0], di : di + out.shape[1]]
                sl_m = valid[dj : dj + out.shape[0], di : di + out.shape[1]]
                vsum += sl_v * weight
                wsum += sl_m * weight
        fillable = missing & (wsum > 0.0)
        if not fillable.any():
            break
        out[fillable] = vsum[fillable] / wsum[fillable]
    return out


def _bin_to_regular(values_masked: np.ndarray, geom: dict[str, Any]) -> np.ndarray:
    """Fast vectorized bin-averaging of masked source values onto the (GRID_NY, GRID_NX) array."""
    flat_idx = geom["flat_idx"]
    total_cells = GRID_NY * GRID_NX
    if np.isfinite(values_masked).all():
        sums = np.bincount(flat_idx, weights=values_masked, minlength=total_cells).astype(np.float32)
        counts = geom["counts"]
    else:
        valid = np.isfinite(values_masked)
        sums = np.bincount(flat_idx[valid], weights=values_masked[valid], minlength=total_cells).astype(np.float32)
        counts = np.bincount(flat_idx[valid], minlength=total_cells).astype(np.float32)

    out = np.full(total_cells, np.nan, dtype=np.float32)
    nonzero = counts > 0.0
    out[nonzero] = sums[nonzero] / counts[nonzero]
    return out.reshape((GRID_NY, GRID_NX))


def _decode_raw_values(raw_bytes: bytes) -> tuple[np.ndarray, dict[str, Any]]:
    """Decode one GRIB2 message into masked float32 values and cached grid geometry."""
    if eccodes is None:
        raise RuntimeError("eccodes is not installed")
    gid = eccodes.codes_new_from_message(raw_bytes)
    try:
        geom = _get_or_build_geometry_map(gid)
        vals = np.asarray(eccodes.codes_get_values(gid), dtype=np.float32)
        bitmap = int(_safe_codes_get(gid, "bitmapPresent", 0))
        if bitmap:
            missing_val = float(_safe_codes_get(gid, "missingValue", 9999.0))
            vals = np.where(np.isclose(vals, missing_val, rtol=0.0, atol=1e-3), np.nan, vals)
        vals_masked = vals[geom["src_mask"]]
        return vals_masked, geom
    finally:
        eccodes.codes_release(gid)


def _decode_hrrr_fields(raw_map: dict[str, bytes]) -> dict[str, np.ndarray]:
    """Decode and regrid all 4 HRRR surface fields with Lambert wind rotation to Earth coordinates."""
    p_vals, _ = _decode_raw_values(raw_map["prmsl"])
    t_vals, _ = _decode_raw_values(raw_map["tmp2m"])
    u_vals, geom = _decode_raw_values(raw_map["u10"])
    v_vals, _ = _decode_raw_values(raw_map["v10"])

    if geom["uv_rel"] == 1 and geom["cos_rot"] is not None and geom["sin_rot"] is not None:
        c = geom["cos_rot"]
        s = geom["sin_rot"]
        u_earth = u_vals * c + v_vals * s
        v_earth = -u_vals * s + v_vals * c
    else:
        u_earth, v_earth = u_vals, v_vals

    prmsl = _fill_nan_neighbors(_bin_to_regular(p_vals / np.float32(100.0), geom), passes=2)
    tmp2m = _fill_nan_neighbors(_bin_to_regular(t_vals - np.float32(273.15), geom), passes=2)
    u10 = _fill_nan_neighbors(_bin_to_regular(u_earth * _MS_TO_KT, geom), passes=2)
    v10 = _fill_nan_neighbors(_bin_to_regular(v_earth * _MS_TO_KT, geom), passes=2)

    return {
        "prmsl": np.ascontiguousarray(prmsl, dtype=np.float32),
        "tmp2m": np.ascontiguousarray(tmp2m, dtype=np.float32),
        "u10": np.ascontiguousarray(u10, dtype=np.float32),
        "v10": np.ascontiguousarray(v10, dtype=np.float32),
    }


def _cycle_cache_path(ymd: str, cyc: int, fhr: int = 0) -> Path:
    return HRRR_CACHE_DIR / f"hrrr_{ymd}_{cyc:02d}z_f{fhr:02d}.npz"


def _save_npz_atomic(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".regional_", suffix=".npz", dir=str(path.parent))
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

    trim_cache(path.parent, path.name.split("_")[0], (0, 6), _MAX_CACHE_FILES)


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
        if any(a.shape != (GRID_NY, GRID_NX) for a in (prmsl, tmp2m, u10, v10)):
            return None
        return {
            "cycle_id": f"{ymd}_{cyc:02d}z_f{fhr:02d}",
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


def _load_newest_disk_cache(fhr: int = 0, max_age_s: float | None = None) -> dict[str, Any] | None:
    if not HRRR_CACHE_DIR.exists():
        return None
    try:
        files = sorted(
            HRRR_CACHE_DIR.glob(f"hrrr_*_f{fhr:02d}.npz"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
    except OSError:
        return None
    now = time.time()
    for f in files:
        if max_age_s is not None:
            try:
                if (now - f.stat().st_mtime) > max_age_s:
                    continue
            except OSError:
                continue
        loaded = _load_npz(f)
        if loaded is not None:
            return loaded
    return None


def get_cached_fhrs() -> list[int]:
    """Return sorted list of forecast hours currently cached in RAM or on disk."""
    found = set(_HRRR_STATES.keys())
    if HRRR_CACHE_DIR.exists():
        for h in AVAILABLE_FHRS:
            if _ACTIVE_CYCLE is not None:
                ymd, cyc = _ACTIVE_CYCLE
                if _cycle_cache_path(ymd, cyc, h).exists():
                    found.add(h)
            else:
                try:
                    if any(HRRR_CACHE_DIR.glob(f"hrrr_*_f{h:02d}.npz")):
                        found.add(h)
                except OSError:
                    pass
    return sorted(h for h in found if h in AVAILABLE_FHRS)


def _read_cached_hrrr(fhr: int, cycle: tuple[str, int] | None) -> dict[str, Any] | None:
    if cycle is not None:
        exact = _load_npz(_cycle_cache_path(*cycle, fhr))
        if exact is not None:
            return exact
    return _load_newest_disk_cache(fhr, max_age_s=_DISK_MAX_AGE_S)


async def get_cached_hrrr(fhr: int = 0) -> dict[str, Any] | None:
    """Non-blocking RAM/disk check for a cached HRRR grid at forecast hour `fhr`."""
    if eccodes is None:
        return None
    fhr = normalize_fhr(fhr)
    cur = _HRRR_STATES.get(fhr)
    if cur is not None:
        return cur
    cycle = _ACTIVE_CYCLE
    disk = await asyncio.to_thread(_read_cached_hrrr, fhr, cycle)
    if disk is not None and cycle == _ACTIVE_CYCLE:
        # A background download may have completed while the file was read.
        return _HRRR_STATES.setdefault(fhr, disk)
    return _HRRR_STATES.get(fhr)


async def _ensure_active_cycle(
    client: httpx.AsyncClient, force_refresh: bool = False
) -> tuple[str, int] | None:
    """Discover the latest hourly NOAA HRRR CONUS cycle, walking back up to 8 hours."""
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
        for back_h in range(0, 9):
            t = utc_now - timedelta(hours=back_h)
            cyc = t.hour
            ymd = t.strftime("%Y%m%d")
            path = _cycle_cache_path(ymd, cyc)
            if not force_refresh and path.exists():
                disk = _HRRR_STATES.get(0)
                target = f"{ymd}_{cyc:02d}z_f00"
                if not disk or disk["cycle_id"] != target:
                    disk = await asyncio.to_thread(_load_npz, path)
                if disk and disk["cycle_id"] == target:
                    _ACTIVE_CYCLE = (ymd, cyc)
                    _HRRR_STATES[0] = disk
                    _LAST_CYCLE_CHECK = time.monotonic()
                    return _ACTIVE_CYCLE
            idx_url = f"{HRRR_S3_BASE}/hrrr.{ymd}/conus/hrrr.t{cyc:02d}z.wrfsfcf00.grib2.idx"
            try:
                r = await client.get(idx_url, timeout=8.0)
                ranges = _parse_idx_ranges(r.text) if r.status_code == 200 else {}
                if len(ranges) == 4:
                    _ANALYSIS_INDEX = (idx_url, ranges)
                    _ACTIVE_CYCLE = (ymd, cyc)
                    _LAST_CYCLE_CHECK = time.monotonic()
                    return _ACTIVE_CYCLE
            except Exception:
                continue

        _LAST_CYCLE_CHECK = time.monotonic()
        if _ACTIVE_CYCLE is None:
            disk = await asyncio.to_thread(_load_newest_disk_cache, 0, max_age_s=_DISK_MAX_AGE_S)
            if disk is not None:
                _ACTIVE_CYCLE = (disk["cycle_ymd"], disk["cycle_hour"])
                _HRRR_STATES[0] = disk
        return _ACTIVE_CYCLE


async def fetch_regional_grid(
    client: httpx.AsyncClient, grib_url: str, ranges: dict[str, tuple[int, int | None]],
    c_ymd: str, c_cyc: int, fhr: int, cache_path: Path,
) -> dict[str, Any]:
    """Fetch just four surface fields from a NOAA Lambert CONUS GRIB2 file."""
    async def fetch_range(key: str, rng: tuple[int, int | None]) -> tuple[str, bytes]:
        start, end = rng
        hdr = {"Range": f"bytes={start}-{end}" if end is not None else f"bytes={start}-"}
        async with client.stream("GET", grib_url, headers=hdr, timeout=25.0) as resp:
            if resp.status_code != 206:
                raise ValueError(f"Missing GRIB range for {key}: HTTP {resp.status_code}")
            data = await resp.aread()
            if end is not None and len(data) != end - start + 1:
                raise ValueError(f"Incomplete GRIB range for {key}")
            return key, data

    raw = await asyncio.gather(*(fetch_range(k, r) for k, r in ranges.items()))
    decoded = await asyncio.to_thread(_decode_hrrr_fields, dict(raw))
    cycle_id = f"{c_ymd}_{c_cyc:02d}z_f{fhr:02d}"
    return {
        "cycle_id": cycle_id,
        "cycle_label": f"{c_ymd[:4]}-{c_ymd[4:6]}-{c_ymd[6:8]} {c_cyc:02d}Z",
        "cycle_short": f"{c_cyc:02d}Z",
        "cycle_ymd": c_ymd,
        "cycle_hour": c_cyc,
        "fhr": fhr,
        "valid_time": _valid_time_iso(c_ymd, c_cyc, fhr),
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "loaded_at": time.monotonic(),
        "cache_path": str(cache_path),
        **decoded,
    }


async def ensure_hrrr_conus(
    client: httpx.AsyncClient | None = None,
    *,
    fhr: int = 0,
    force_refresh: bool = False,
    stage_cycle: tuple[str, int] | None = None,
) -> dict[str, Any] | None:
    """Load an HRRR grid, or stage a specific cycle to disk without changing the live view."""
    if eccodes is None:
        return None
    fhr = normalize_fhr(fhr)

    now = time.monotonic()
    existing = _HRRR_STATES.get(fhr)
    if (
        existing is not None
        and stage_cycle is None
        and _ACTIVE_CYCLE is not None
        and existing.get("cycle_id") == f"{_ACTIVE_CYCLE[0]}_{_ACTIVE_CYCLE[1]:02d}z_f{fhr:02d}"
        and not force_refresh
        and (now - _LAST_CYCLE_CHECK) < _CHECK_INTERVAL_S
    ):
        return existing

    close_client = client is None or client.is_closed
    if close_client:
        client = httpx.AsyncClient(timeout=25.0, headers=HEADERS)
    assert client is not None
    try:
        cycle = stage_cycle or await _ensure_active_cycle(client, force_refresh=force_refresh)
        if cycle is None:
            return _HRRR_STATES.get(fhr) or await asyncio.to_thread(_load_newest_disk_cache, fhr, max_age_s=_DISK_MAX_AGE_S)
        ymd, cyc = cycle

        async with _get_fhr_lock(fhr):
            target_id = f"{ymd}_{cyc:02d}z_f{fhr:02d}"
            cur = _HRRR_STATES.get(fhr)
            if stage_cycle is None and cur is not None and cur.get("cycle_id") == target_id and not force_refresh:
                return cur

            cache_path = _cycle_cache_path(ymd, cyc, fhr)
            if not force_refresh and cache_path.exists():
                disk_loaded = await asyncio.to_thread(_load_npz, cache_path)
                if disk_loaded is not None and disk_loaded["cycle_id"] == target_id:
                    if stage_cycle is None:
                        _HRRR_STATES[fhr] = disk_loaded
                    return disk_loaded

            if stage_cycle is not None and cur is not None and cur.get("cycle_id") == target_id:
                await asyncio.to_thread(_save_npz_atomic, cache_path, cur)
                return cur

            # Resolve .idx; if fhr > 0 is still uploading on newest cycle, walk back up to 3 hours
            base_dt = datetime.strptime(f"{ymd}{cyc:02d}", "%Y%m%d%H").replace(tzinfo=timezone.utc)
            chosen: tuple[str, int, str, dict[str, tuple[int, int | None]]] | None = None
            max_back = 3 if fhr > 0 and stage_cycle is None else 0
            for extra_h in range(0, max_back + 1):
                t = base_dt - timedelta(hours=extra_h)
                c_ymd = t.strftime("%Y%m%d")
                c_cyc = t.hour
                grib_url = f"{HRRR_S3_BASE}/hrrr.{c_ymd}/conus/hrrr.t{c_cyc:02d}z.wrfsfcf{fhr:02d}.grib2"
                if not stage_cycle and _ANALYSIS_INDEX and _ANALYSIS_INDEX[0] == f"{grib_url}.idx":
                    chosen = (c_ymd, c_cyc, grib_url, _ANALYSIS_INDEX[1])
                    break
                try:
                    idx_resp = await client.get(f"{grib_url}.idx", timeout=10.0)
                    if idx_resp.status_code != 200:
                        continue
                    ranges = _parse_idx_ranges(idx_resp.text)
                    if len(ranges) == 4:
                        chosen = (c_ymd, c_cyc, grib_url, ranges)
                        break
                except Exception:
                    continue

            if chosen is None:
                return None if stage_cycle else cur or await asyncio.to_thread(_load_newest_disk_cache, fhr, max_age_s=_DISK_MAX_AGE_S)

            c_ymd, c_cyc, grib_url, ranges = chosen
            cycle_id = f"{c_ymd}_{c_cyc:02d}z_f{fhr:02d}"
            cache_path = _cycle_cache_path(c_ymd, c_cyc, fhr)
            if extra_h and not force_refresh and cache_path.exists():
                disk_loaded = await asyncio.to_thread(_load_npz, cache_path)
                if disk_loaded is not None and disk_loaded["cycle_id"] == cycle_id:
                    _HRRR_STATES[fhr] = disk_loaded
                    return disk_loaded

            state = await fetch_regional_grid(client, grib_url, ranges, c_ymd, c_cyc, fhr, cache_path)
            try:
                await asyncio.to_thread(_save_npz_atomic, cache_path, state)
            except Exception:
                if stage_cycle is not None:
                    return None
            if stage_cycle is None:
                _HRRR_STATES[fhr] = state
            return state
    except Exception:
        return None if stage_cycle else _HRRR_STATES.get(fhr) or await asyncio.to_thread(_load_newest_disk_cache, fhr, max_age_s=_DISK_MAX_AGE_S)
    finally:
        if close_client:
            await client.aclose()


async def _warmup_worker(client: httpx.AsyncClient | None, fhr: int) -> None:
    try:
        res = await ensure_hrrr_conus(client, fhr=fhr)
        if res is None:
            _FAILED_WARMUP_UNTIL[fhr] = time.monotonic() + _WARMUP_FAIL_COOLDOWN_S
        else:
            _FAILED_WARMUP_UNTIL.pop(fhr, None)
    except Exception:
        _FAILED_WARMUP_UNTIL[fhr] = time.monotonic() + _WARMUP_FAIL_COOLDOWN_S
    finally:
        _WARMUP_TASKS.pop(fhr, None)


def trigger_hrrr_warmup(client: httpx.AsyncClient | None = None, fhr: int = 0) -> bool:
    """Schedule a non-blocking background download of HRRR `fhr` once per cycle/fhr.

    Returns True if a warmup task is now active (newly started or already running).
    """
    if eccodes is None:
        return False
    fhr = normalize_fhr(fhr)

    task = _WARMUP_TASKS.get(fhr)
    if task is not None and not task.done():
        return True

    now = time.monotonic()
    if now < _FAILED_WARMUP_UNTIL.get(fhr, 0.0):
        return False

    cur = _HRRR_STATES.get(fhr)
    if (
        cur is not None
        and _ACTIVE_CYCLE is not None
        and cur.get("cycle_id") == f"{_ACTIVE_CYCLE[0]}_{_ACTIVE_CYCLE[1]:02d}z_f{fhr:02d}"
        and (now - _LAST_CYCLE_CHECK) < _CHECK_INTERVAL_S
    ):
        return False

    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return False

    _WARMUP_TASKS[fhr] = loop.create_task(_warmup_worker(client, fhr))
    return True


def _sample_hrrr_bilinear(
    arr: np.ndarray, target_lats: np.ndarray, target_lons: np.ndarray
) -> np.ndarray:
    """NaN-safe vectorized bilinear interpolation on the regular 0.05° CONUS grid."""
    nj, ni = arr.shape
    fy = np.clip((target_lats - GRID_LAT_MIN) / GRID_STEP, 0.0, nj - 1.0001)
    y0 = np.floor(fy).astype(np.int32)
    y1 = np.minimum(y0 + 1, nj - 1)
    ty = (fy - y0)[:, None]

    fx = np.clip((target_lons - GRID_LON_MIN) / GRID_STEP, 0.0, ni - 1.0001)
    x0 = np.floor(fx).astype(np.int32)
    x1 = np.minimum(x0 + 1, ni - 1)
    tx = (fx - x0)[None, :]

    v00 = arr[y0[:, None], x0[None, :]]
    v10 = arr[y0[:, None], x1[None, :]]
    v01 = arr[y1[:, None], x0[None, :]]
    v11 = arr[y1[:, None], x1[None, :]]

    m00 = np.isfinite(v00)
    m10 = np.isfinite(v10)
    m01 = np.isfinite(v01)
    m11 = np.isfinite(v11)

    w00 = (1.0 - tx) * (1.0 - ty) * m00
    w10 = tx * (1.0 - ty) * m10
    w01 = (1.0 - tx) * ty * m01
    w11 = tx * ty * m11
    wsum = w00 + w10 + w01 + w11

    num = (
        np.where(m00, v00, 0.0) * w00
        + np.where(m10, v10, 0.0) * w10
        + np.where(m01, v01, 0.0) * w01
        + np.where(m11, v11, 0.0) * w11
    )
    out = np.full(num.shape, np.nan, dtype=np.float32)
    ok = wsum > 0.0
    out[ok] = num[ok] / wsum[ok]
    return out


def _gaussian_smooth_3x3(grid: np.ndarray, passes: int = 1) -> np.ndarray:
    """NaN-aware 3x3 binomial filter for crisp, smooth mesoscale isobars."""
    out = grid.astype(np.float64, copy=True)
    for _ in range(passes):
        p = np.pad(out, 1, mode="edge")
        valid_mask = np.isfinite(p)
        valid = valid_mask.astype(np.float64)
        safe = np.where(valid_mask, p, 0.0)
        h, w = out.shape
        num = (
            4.0 * safe[1 : h + 1, 1 : w + 1]
            + 2.0 * (safe[:h, 1 : w + 1] + safe[2 : h + 2, 1 : w + 1] + safe[1 : h + 1, :w] + safe[1 : h + 1, 2 : w + 2])
            + (safe[:h, :w] + safe[:h, 2 : w + 2] + safe[2 : h + 2, :w] + safe[2 : h + 2, 2 : w + 2])
        )
        den = (
            4.0 * valid[1 : h + 1, 1 : w + 1]
            + 2.0 * (valid[:h, 1 : w + 1] + valid[2 : h + 2, 1 : w + 1] + valid[1 : h + 1, :w] + valid[1 : h + 1, 2 : w + 2])
            + (valid[:h, :w] + valid[:h, 2 : w + 2] + valid[2 : h + 2, :w] + valid[2 : h + 2, 2 : w + 2])
        )
        nxt = np.full_like(out, np.nan)
        ok = den > 0.0
        nxt[ok] = num[ok] / den[ok]
        out = nxt
    return out


def sample_hrrr_point(state: dict[str, Any], lat: float, lon: float, model: str = "HRRR") -> dict[str, Any] | None:
    """Bilinearly interpolate a single point from a loaded HRRR grid; returns None if outside domain."""
    lat_f = float(lat)
    lon_f = ((float(lon) + 180.0) % 360.0) - 180.0
    if not (GRID_LAT_MIN <= lat_f <= GRID_LAT_MAX and GRID_LON_MIN <= lon_f <= GRID_LON_MAX):
        return None
    t_lat = np.array([lat_f], dtype=np.float64)
    t_lon = np.array([lon_f], dtype=np.float64)
    p_hpa = float(_sample_hrrr_bilinear(state["prmsl"], t_lat, t_lon)[0, 0])
    t_c = float(_sample_hrrr_bilinear(state["tmp2m"], t_lat, t_lon)[0, 0])
    u_kt = float(_sample_hrrr_bilinear(state["u10"], t_lat, t_lon)[0, 0])
    v_kt = float(_sample_hrrr_bilinear(state["v10"], t_lat, t_lon)[0, 0])
    if not all(math.isfinite(x) for x in (p_hpa, t_c, u_kt, v_kt)):
        return None

    wind_kt_raw = math.hypot(u_kt, v_kt)
    if wind_kt_raw > 0.1:
        wdir = round((math.degrees(math.atan2(-u_kt, -v_kt)) + 360.0) % 360.0, 0) % 360.0
        wcard = compass_dir(wdir)
    else:
        wdir = 0.0
        wcard = "CALM"

    cycle_short = state.get("cycle_short") or ""
    source = f"{model} 3km ({cycle_short})" if cycle_short else f"{model} 3km"
    return {
        "lat": round(lat_f, 4),
        "lon": round(lon_f, 4),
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


def slice_hrrr_region(
    state: dict[str, Any],
    *,
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    barb_ny: int = 11,
    barb_nx: int = 13,
    contour_max_dim: int = 64,
) -> dict[str, Any] | None:
    """Slice a CONUS viewport from the 0.05° HRRR grid; matches `slice_gfs_region`'s dict shape."""
    lat_min = max(GRID_LAT_MIN, min(GRID_LAT_MAX, float(lat_min)))
    lat_max = max(GRID_LAT_MIN, min(GRID_LAT_MAX, float(lat_max)))
    lon_min = max(GRID_LON_MIN, min(GRID_LON_MAX, float(lon_min)))
    lon_max = max(GRID_LON_MIN, min(GRID_LON_MAX, float(lon_max)))
    if lat_max <= lat_min:
        lat_max = min(GRID_LAT_MAX, lat_min + 0.1)
    if lon_max <= lon_min:
        lon_max = min(GRID_LON_MAX, lon_min + 0.1)
    if lat_max <= lat_min or lon_max <= lon_min:
        return None

    lat_span = lat_max - lat_min
    lon_span = lon_max - lon_min

    # Native 0.05° HRRR grid has 20 pts/deg (5x sharper than GFS 0.25°)
    native_ny = max(21, min(contour_max_dim, int(round(lat_span / GRID_STEP)) + 1))
    native_nx = max(25, min(contour_max_dim + 20, int(round(lon_span / GRID_STEP)) + 1))
    c_lats = np.linspace(lat_min, lat_max, native_ny, dtype=np.float64)
    c_lons = np.linspace(lon_min, lon_max, native_nx, dtype=np.float64)

    p_contour = _sample_hrrr_bilinear(state["prmsl"], c_lats, c_lons)
    if not np.isfinite(p_contour).any():
        return None
    # Preserve the curved CONUS footprint. Never extend edge values offshore
    # just to fill the rectangular viewport.
    smooth_passes = 2 if max(lat_span, lon_span) >= 8.0 else 1
    p_contour_smooth = _gaussian_smooth_3x3(p_contour, passes=smooth_passes)

    p_contour_smooth[~np.isfinite(p_contour)] = np.nan

    b_lats = np.linspace(lat_min, lat_max, barb_ny, dtype=np.float64)
    b_lons = np.linspace(lon_min, lon_max, barb_nx, dtype=np.float64)

    p_barb = _sample_hrrr_bilinear(state["prmsl"], b_lats, b_lons)
    t_barb = _sample_hrrr_bilinear(state["tmp2m"], b_lats, b_lons)
    u_barb = _sample_hrrr_bilinear(state["u10"], b_lats, b_lons)
    v_barb = _sample_hrrr_bilinear(state["v10"], b_lats, b_lons)
    if not (np.isfinite(p_barb) & np.isfinite(t_barb) & np.isfinite(u_barb) & np.isfinite(v_barb)).any():
        return None

    native_pts_in_box = max(
        1,
        (int(math.ceil(lat_span / GRID_STEP)) + 1) * (int(math.ceil(lon_span / GRID_STEP)) + 1),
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


def get_hrrr_status() -> dict[str, Any]:
    warming_fhrs = sorted(h for h, t in _WARMUP_TASKS.items() if t is not None and not t.done())
    base = _HRRR_STATES.get(0) or (next(iter(_HRRR_STATES.values())) if _HRRR_STATES else None)
    if base is None:
        return {
            "loaded": False,
            "decoder_available": is_grib_decoder_available(),
            "cache_dir": str(HRRR_CACHE_DIR),
            "available_fhrs": list(AVAILABLE_FHRS),
            "cached_fhrs": get_cached_fhrs(),
            "warming_fhrs": warming_fhrs,
        }
    return {
        "loaded": True,
        "decoder_available": True,
        "cycle_id": base["cycle_id"],
        "cycle_label": base["cycle_label"],
        "cycle_short": base["cycle_short"],
        "fetched_at": base["fetched_at"],
        "shape": list(base["prmsl"].shape),
        "grid_points": int(base["prmsl"].size),
        "cache_path": base["cache_path"],
        "available_fhrs": list(AVAILABLE_FHRS),
        "cached_fhrs": get_cached_fhrs(),
        "warming_fhrs": warming_fhrs,
    }
