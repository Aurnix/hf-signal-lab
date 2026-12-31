"""NOAA GFS 0.25° Global GRIB2 surface-grid downloader, disk cache, and instant local viewport slicer.

Pulls only the 4 surface fields (PRMSL, TMP 2m, UGRD 10m, VGRD 10m — ~3.7 MB total) via HTTP 206
byte-range requests from AWS Open Data (`noaa-gfs-bdp-pds.s3.amazonaws.com`, zero API key, zero
rate limits), decodes into a global 721x1440 float32 grid (lat -90..+90 ascending, lon -180..+179.75),
caches on disk in `~/.hf-signal-lab/gfs_cache/`, and slices any viewport on Earth locally in <15 ms.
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

try:
    import eccodes  # type: ignore
except Exception:  # pragma: no cover - optional runtime fallback
    eccodes = None  # type: ignore

GFS_S3_BASE = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"
GFS_CACHE_DIR = Path.home() / ".hf-signal-lab" / "gfs_cache"
HEADERS = {"User-Agent": "HF-AI-Signal-Lab/1.0"}

# Exact .idx field tokens -> internal key
TARGET_FIELDS: dict[str, str] = {
    ":PRMSL:mean sea level:": "prmsl",
    ":TMP:2 m above ground:": "tmp2m",
    ":UGRD:10 m above ground:": "u10",
    ":VGRD:10 m above ground:": "v10",
}

_GFS_STATE: dict[str, Any] | None = None
_LAST_CYCLE_CHECK: float = 0.0
_GFS_LOCK: asyncio.Lock | None = None
_CHECK_INTERVAL_S = 1800.0  # Re-check S3 for a newer 6-hour GFS cycle every 30 min
_MAX_CACHE_FILES = 3


def _get_lock() -> asyncio.Lock:
    global _GFS_LOCK
    if _GFS_LOCK is None:
        _GFS_LOCK = asyncio.Lock()
    return _GFS_LOCK


def is_grib_decoder_available() -> bool:
    return eccodes is not None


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

    # Ensure latitude runs south (-90) -> north (+90)
    if lat0 > lat1:
        vals = vals[::-1, :]

    # Convert longitude 0..359.75 -> -180..+179.75 by rolling half-width
    if lon0 >= -1.0 and lon0 <= 1.0 and ni % 2 == 0:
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

    # Prune old cached cycles beyond _MAX_CACHE_FILES
    try:
        files = sorted(GFS_CACHE_DIR.glob("gfs_*.npz"), key=lambda p: p.stat().st_mtime, reverse=True)
        for old in files[_MAX_CACHE_FILES:]:
            old.unlink(missing_ok=True)
    except OSError:
        pass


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


def _load_newest_disk_cache() -> dict[str, Any] | None:
    if not GFS_CACHE_DIR.exists():
        return None
    files = sorted(GFS_CACHE_DIR.glob("gfs_*.npz"), key=lambda p: p.stat().st_mtime, reverse=True)
    for f in files:
        loaded = _load_npz(f)
        if loaded is not None:
            return loaded
    return None


async def _discover_latest_cycle(
    client: httpx.AsyncClient, fhr: int = 0
) -> tuple[str, int, str, dict[str, tuple[int, int | None]]] | None:
    """Locate the latest published NOAA GFS 0.25° cycle on AWS S3 and parse its .idx byte ranges."""
    now = datetime.now(timezone.utc)
    # GFS runs at 00/06/12/18Z and typically lands on S3 ~3.5h after cycle time
    for back_h in range(0, 36, 6):
        t = now - timedelta(hours=back_h)
        cyc = (t.hour // 6) * 6
        ymd = t.strftime("%Y%m%d")
        grib_url = f"{GFS_S3_BASE}/gfs.{ymd}/{cyc:02d}/atmos/gfs.t{cyc:02d}z.pgrb2.0p25.f{fhr:03d}"
        idx_url = f"{grib_url}.idx"
        try:
            r = await client.get(idx_url, timeout=8.0)
            if r.status_code != 200:
                continue
            ranges = _parse_idx_ranges(r.text)
            if len(ranges) == len(TARGET_FIELDS):
                return (ymd, cyc, grib_url, ranges)
        except Exception:
            continue
    return None


async def ensure_global_gfs(
    client: httpx.AsyncClient | None = None,
    *,
    force_refresh: bool = False,
) -> dict[str, Any] | None:
    """Ensure the latest NOAA GFS 0.25° global surface grid is loaded in RAM (with disk cache)."""
    global _GFS_STATE, _LAST_CYCLE_CHECK
    if eccodes is None:
        return None

    now = time.monotonic()
    if _GFS_STATE is not None and not force_refresh and (now - _LAST_CYCLE_CHECK) < _CHECK_INTERVAL_S:
        return _GFS_STATE

    async with _get_lock():
        now = time.monotonic()
        if _GFS_STATE is not None and not force_refresh and (now - _LAST_CYCLE_CHECK) < _CHECK_INTERVAL_S:
            return _GFS_STATE

        # Warm from disk cache immediately if RAM is empty so offline starts work instantly
        if _GFS_STATE is None:
            disk_state = _load_newest_disk_cache()
            if disk_state is not None:
                _GFS_STATE = disk_state

        close_client = client is None
        if client is None:
            client = httpx.AsyncClient(timeout=20.0, headers=HEADERS)
        try:
            discovered = await _discover_latest_cycle(client, fhr=0)
            _LAST_CYCLE_CHECK = time.monotonic()
            if discovered is None:
                return _GFS_STATE

            ymd, cyc, grib_url, ranges = discovered
            cycle_id = f"{ymd}_{cyc:02d}z_f000"
            if _GFS_STATE is not None and _GFS_STATE.get("cycle_id") == cycle_id and not force_refresh:
                return _GFS_STATE

            # Check if this exact cycle is already cached on disk
            cache_path = _cycle_cache_path(ymd, cyc, 0)
            if not force_refresh and cache_path.exists():
                disk_loaded = _load_npz(cache_path)
                if disk_loaded is not None:
                    _GFS_STATE = disk_loaded
                    return _GFS_STATE

            # Download only the 4 surface GRIB2 byte ranges in parallel (~3.7 MB total)
            async def fetch_range(key: str, rng: tuple[int, int | None]) -> tuple[str, bytes]:
                start, end = rng
                hdr = {"Range": f"bytes={start}-{end}" if end is not None else f"bytes={start}-"}
                resp = await client.get(grib_url, headers=hdr, timeout=20.0)
                if resp.status_code not in (200, 206):
                    raise RuntimeError(f"GFS range fetch failed for {key}: HTTP {resp.status_code}")
                return key, resp.content

            fetched = await asyncio.gather(*(fetch_range(k, r) for k, r in ranges.items()))
            raw_map = dict(fetched)

            # Decode GRIB2 messages in worker thread so event loop stays responsive
            def _decode_all() -> dict[str, np.ndarray]:
                return {
                    "prmsl": _decode_grib2_message(raw_map["prmsl"]) / np.float32(100.0),  # Pa -> hPa
                    "tmp2m": _decode_grib2_message(raw_map["tmp2m"]) - np.float32(273.15),  # K -> °C
                    "u10": _decode_grib2_message(raw_map["u10"]) * np.float32(1.9438445),  # m/s -> kt
                    "v10": _decode_grib2_message(raw_map["v10"]) * np.float32(1.9438445),  # m/s -> kt
                }

            decoded = await asyncio.to_thread(_decode_all)
            state: dict[str, Any] = {
                "cycle_id": cycle_id,
                "cycle_label": f"{ymd[:4]}-{ymd[4:6]}-{ymd[6:8]} {cyc:02d}Z",
                "cycle_short": f"{cyc:02d}Z",
                "cycle_ymd": ymd,
                "cycle_hour": cyc,
                "fhr": 0,
                "fetched_at": datetime.now(timezone.utc).isoformat(),
                "loaded_at": time.monotonic(),
                "cache_path": str(cache_path),
                **decoded,
            }
            try:
                await asyncio.to_thread(_save_npz_atomic, cache_path, state)
            except Exception:
                pass
            _GFS_STATE = state
            return _GFS_STATE
        except Exception:
            return _GFS_STATE
        finally:
            if close_client:
                await client.aclose()


def _sample_global_bilinear(
    arr: np.ndarray, target_lats: np.ndarray, target_lons: np.ndarray
) -> np.ndarray:
    """Vectorized bilinear interpolation on the global (721, 1440) 0.25° grid with longitude wrap."""
    nj, ni = arr.shape  # 721, 1440
    # lat index: -90 -> 0, +90 -> 720
    fy = np.clip((target_lats + 90.0) * 4.0, 0.0, nj - 1.0001)
    y0 = np.floor(fy).astype(np.int32)
    y1 = np.minimum(y0 + 1, nj - 1)
    ty = (fy - y0)[:, None]  # (ny, 1)

    # lon index: wrap any longitude seamlessly into [-180, +180) -> [0, 1440)
    lon_wrapped = ((target_lons + 180.0) % 360.0) * 4.0
    x0 = np.floor(lon_wrapped).astype(np.int32) % ni
    x1 = (x0 + 1) % ni
    tx = (lon_wrapped - np.floor(lon_wrapped))[None, :]  # (1, nx)

    v00 = arr[y0[:, None], x0[None, :]]
    v10 = arr[y0[:, None], x1[None, :]]
    v01 = arr[y1[:, None], x0[None, :]]
    v11 = arr[y1[:, None], x1[None, :]]

    bot = v00 * (1.0 - tx) + v10 * tx
    top = v01 * (1.0 - tx) + v11 * tx
    return (bot * (1.0 - ty) + top * ty).astype(np.float32)


def _gaussian_smooth_3x3(grid: np.ndarray, passes: int = 1) -> np.ndarray:
    """Light 3x3 binomial filter for clean meteorological isobars without distorting pressure centers."""
    out = grid.astype(np.float64, copy=True)
    for _ in range(passes):
        p = np.pad(out, 1, mode="edge")
        out = (
            4.0 * p[1:-1, 1:-1]
            + 2.0 * (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:])
            + (p[:-2, :-2] + p[:-2, 2:] + p[2:, :-2] + p[2:, 2:])
        ) / 16.0
    return out


def slice_gfs_region(
    state: dict[str, Any],
    *,
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    barb_ny: int = 13,
    barb_nx: int = 17,
    contour_max_dim: int = 45,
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

    # Choose contour mesh size proportional to native 0.25° GFS grid (clamped to smooth 21..45 cells)
    native_ny = max(21, min(contour_max_dim, int(round(lat_span * 4.0)) + 1))
    native_nx = max(25, min(contour_max_dim + 12, int(round(lon_span * 4.0)) + 1))
    c_lats = np.linspace(lat_min, lat_max, native_ny, dtype=np.float64)
    c_lons = np.linspace(lon_min, lon_max, native_nx, dtype=np.float64)

    p_contour = _sample_global_bilinear(state["prmsl"], c_lats, c_lons)
    # One gentle 3x3 binomial pass removes 0.25° topography stair-steps on regional isobars
    smooth_passes = 2 if max(lat_span, lon_span) >= 12.0 else 1
    p_contour_smooth = _gaussian_smooth_3x3(p_contour, passes=smooth_passes)

    # Uniform wind-barb / extrema / front grid across viewport
    b_lats = np.linspace(lat_min, lat_max, barb_ny, dtype=np.float64)
    b_lons = np.linspace(lon_min, lon_max, barb_nx, dtype=np.float64)

    p_barb = _sample_global_bilinear(state["prmsl"], b_lats, b_lons)
    t_barb = _sample_global_bilinear(state["tmp2m"], b_lats, b_lons)
    u_barb = _sample_global_bilinear(state["u10"], b_lats, b_lons)
    v_barb = _sample_global_bilinear(state["v10"], b_lats, b_lons)

    # Compute native GFS 0.25° cells actually spanning this viewport for honest metadata
    native_pts_in_box = max(
        1,
        (int(math.ceil(lat_span * 4.0)) + 1) * (int(math.ceil(lon_span * 4.0)) + 1),
    )

    return {
        "cycle_label": state["cycle_label"],
        "cycle_short": state["cycle_short"],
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
    if _GFS_STATE is None:
        return {
            "loaded": False,
            "decoder_available": is_grib_decoder_available(),
            "cache_dir": str(GFS_CACHE_DIR),
        }
    return {
        "loaded": True,
        "decoder_available": True,
        "cycle_id": _GFS_STATE["cycle_id"],
        "cycle_label": _GFS_STATE["cycle_label"],
        "fetched_at": _GFS_STATE["fetched_at"],
        "shape": list(_GFS_STATE["prmsl"].shape),
        "global_points": int(_GFS_STATE["prmsl"].size),
        "cache_path": _GFS_STATE["cache_path"],
    }
