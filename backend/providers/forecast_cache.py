"""Model run inventory and bounded retention for offline forecasts."""
from __future__ import annotations

import zlib
from datetime import datetime
from pathlib import Path
from typing import Any
from zipfile import BadZipFile

import numpy as np


def disk_inventory(cache_dir: Path, model: str, hours: tuple[int, ...]) -> list[dict[str, Any]]:
    """Inventory runs on disk, newest first. RAM entries may not survive a restart.

    Read only the small NPZ metadata fields. This checks the run and lead but
    does not decompress the weather arrays or establish their freshness.
    """
    width = 3 if model == "gfs" else 2
    runs: dict[str, set[int]] = {}
    try:
        paths = list(cache_dir.glob(f"{model}_*.npz"))
    except OSError:
        return []
    for path in paths:
        try:
            with np.load(path, allow_pickle=False) as archive:
                if not {"prmsl", "tmp2m", "u10", "v10", "fetched_at"}.issubset(archive.files):
                    continue
                ymd = str(archive["cycle_ymd"].item())
                cyc = int(archive["cycle_hour"].item())
                fhr = int(archive["fhr"].item())
            if fhr not in hours or path.name != f"{model}_{ymd}_{cyc:02d}z_f{fhr:0{width}d}.npz":
                continue
            if len(ymd) != 8 or (model == "gfs" and cyc % 6):
                continue
            run = datetime.strptime(ymd, "%Y%m%d").replace(hour=cyc)
            runs.setdefault(run.strftime("%Y-%m-%dT%H:00:00Z"), set()).add(fhr)
        except (OSError, ValueError, KeyError, TypeError, OverflowError, EOFError, BadZipFile, zlib.error, RuntimeError):
            # A download may have been interrupted, replaced or evicted.
            continue
    return [{"cycle_utc": run, "cached_fhrs": sorted(runs[run])} for run in sorted(runs, reverse=True)]


def trim_cache(cache_dir: Path, model: str, targets: tuple[int, ...], limit: int) -> None:
    """Retain the most recent complete target set while a new run fills in."""
    try:
        paths = sorted(cache_dir.glob(f"{model}_*.npz"), reverse=True)
        if len(paths) <= limit:
            return
        width = 3 if model == "gfs" else 2
        runs = disk_inventory(cache_dir, model, targets)
        protected: set[str] = set()
        for run in runs:
            if len(run["cached_fhrs"]) == len(targets):
                stamp = datetime.strptime(run["cycle_utc"], "%Y-%m-%dT%H:%M:%SZ").strftime("%Y%m%d_%Hz")
                protected = {f"{model}_{stamp}_f{h:0{width}d}.npz" for h in targets}
                break
        # Filenames contain a zero-padded UTC model cycle. Modification times
        # can put a repaired old file ahead of a newer forecast.
        paths.sort(key=lambda path: path.name not in protected)
        for path in paths[limit:]:
            path.unlink(missing_ok=True)
    except OSError:
        pass
