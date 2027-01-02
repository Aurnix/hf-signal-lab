"""On-demand NOAA RRFS CONUS surface grids, sharing the HRRR Lambert decoder."""
from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

from . import hrrr_conus as regional

_BASE = "https://noaa-rrfs-ops-pds.s3.amazonaws.com"
RRFS_CACHE_DIR = Path.home() / ".hf-signal-lab" / "rrfs_cache"
_GRIDS: dict[int, dict[str, Any]] = {}
_RECHECK: dict[int, float] = {}
_LOCKS: dict[int, asyncio.Lock] = {}
_LOG = logging.getLogger(__name__)


def get_cached_fhrs(grid: dict[str, Any]) -> list[int]:
    prefix = f"rrfs_{grid['cycle_ymd']}_{grid['cycle_hour']:02d}z_f"
    return [h for h in regional.AVAILABLE_FHRS if (RRFS_CACHE_DIR / f"{prefix}{h:02d}.npz").exists()]


def _load_recent(fhr: int, cutoff: datetime) -> dict[str, Any] | None:
    for path in sorted(RRFS_CACHE_DIR.glob(f"rrfs_*_f{fhr:02d}.npz"), reverse=True):
        if path.name < f"rrfs_{cutoff:%Y%m%d_%H}z":
            break
        state = regional._load_npz(path)
        if state and path.stem == f"rrfs_{state['cycle_id']}":
            return state
    return None


async def get_cached_rrfs(fhr: int) -> dict[str, Any] | None:
    """Read local data only. Auto can use this without starting another download."""
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(hours=9)
    state = _GRIDS.get(fhr)
    if state and state["cycle_id"] >= cutoff.strftime("%Y%m%d_%Hz"):
        return state
    disk = await asyncio.to_thread(_load_recent, fhr, cutoff)
    if _GRIDS.get(fhr) is not state:
        return _GRIDS.get(fhr)
    if disk:
        _GRIDS[fhr] = disk
    return disk


async def ensure_rrfs_conus(client: httpx.AsyncClient, fhr: int) -> dict[str, Any] | None:
    if fhr not in regional.AVAILABLE_FHRS:
        return None
    async with _LOCKS.setdefault(fhr, asyncio.Lock()):
        cached = await get_cached_rrfs(fhr)
        if time.monotonic() < _RECHECK.get(fhr, 0) or not regional.is_grib_decoder_available():
            return cached
        now = datetime.now(timezone.utc)
        for back in range(0, 10 - now.hour % 3, 3):
            run = now - timedelta(hours=now.hour % 3 + back)
            ymd, hour = run.strftime("%Y%m%d"), run.hour
            ident = f"{ymd}_{hour:02d}z_f{fhr:02d}"
            if cached and cached["cycle_id"] >= ident:
                _RECHECK[fhr] = time.monotonic() + 900
                return cached
            url = (f"{_BASE}/rrfs.{ymd}/{hour:02d}/"
                   f"rrfs.t{hour:02d}z.2dfld.3km.f{fhr:03d}.conus.grib2")
            path = RRFS_CACHE_DIR / f"rrfs_{ident}.npz"
            try:
                index = await client.get(url + ".idx", timeout=6)
                if index.status_code in (403, 404):
                    continue
                index.raise_for_status()
                ranges = regional._parse_idx_ranges(index.text)
                if len(ranges) != 4:
                    continue
                grid = await regional.fetch_regional_grid(client, url, ranges, ymd, hour, fhr, path)
            except Exception:
                _LOG.warning("RRFS download or GRIB decode failed for %s", ident, exc_info=True)
                break
            _GRIDS[fhr] = grid
            _RECHECK[fhr] = time.monotonic() + 900
            try:
                await asyncio.to_thread(regional._save_npz_atomic, path, grid)
            except OSError:
                _LOG.warning("Could not persist RRFS grid %s", ident, exc_info=True)
            return grid
        _RECHECK[fhr] = time.monotonic() + 90
        return cached
