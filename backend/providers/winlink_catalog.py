"""Winlink / Saildocs-style HF weather request composer, NOAA text catalog, and GFS GRIB responder.

Provides:
1. `WINLINK_CATALOG` + `list_winlink_catalog()`: curated NOAA OPC High Seas, NWS Offshore,
   NHC Tropical Weather Outlook, and SWPC 3-Day Solar/Geomagnetic text products with offline
   cache status (`~/.hf-signal-lab/winlink_cache/`).
2. `fetch_winlink_product()`: live fetch with fallback URLs, atomic JSON disk cache, offline
   cache serving, and HF airtime/compression calculations (4.07 kbps / 2.4 kbps / 1.2 kbps).
3. `build_saildocs_query()`: canonical Saildocs GRIB email/HF request generator with grid
   sizing, raw GRIB2 vs `wx_grid_v2` wire-byte estimates, and modem airtime breakdowns.
4. `fulfill_grib_request()`: slices the local NOAA GFS 0.25° engine for any box on Earth and
   encodes a real CRC-32 verified `wx_grid_v2` binary wire packet for HF TX or offline ingest.
"""
from __future__ import annotations

import json
import math
import os
import tempfile
import time
import zlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence

import httpx

from . import gfs_global, synoptic, wx_bundle
from .maidenhead import latlon_to_maidenhead

HEADERS = {"User-Agent": "HF-AI-Signal-Lab/1.0"}
WINLINK_CACHE_DIR = Path.home() / ".hf-signal-lab" / "winlink_cache"
CACHE_TTL_S = 900.0  # 15 minutes before re-fetching a cached NOAA text bulletin

# Legacy comparison profiles (bps). Field names retained for API compatibility.
TX_BPS_4KBPS = 4070.0  # Legacy estimate, independent of current modem MCS
TX_BPS_2400 = 2400.0  # VARA HF 2400 bps tier
TX_BPS_1200 = 1200.0  # Robust MCS 2 fallback

SAILDOCS_TO = "query@saildocs.com"
SAILDOCS_DEFAULT_HOURS: tuple[int, ...] = (0, 12, 24, 48)
SAILDOCS_DEFAULT_FIELDS: tuple[str, ...] = ("PRMSL", "WIND", "TMP")

WINLINK_CATALOG: list[dict[str, Any]] = [
    {
        "id": "OPC_PAC_HIGH_SEAS",
        "category": "HIGH SEAS",
        "region": "North Pacific",
        "title": "North Pacific High Seas Forecast",
        "summary": "NOAA OPC synoptic overview, gales, storm warnings, and 24-48h seas forecast for the North Pacific (HSFEP1).",
        "urls": [
            "https://tgftp.nws.noaa.gov/data/raw/fz/fzpn01.kwbc.hsf.ep1.txt",
            "https://ocean.weather.gov/shtml/NFDHSFEP1.txt",
            "https://tgftp.nws.noaa.gov/data/raw/fz/fzpn40.phfo.hsf.np.txt",
        ],
    },
    {
        "id": "OPC_EPAC_HIGH_SEAS",
        "category": "HIGH SEAS",
        "region": "East Pacific",
        "title": "East Pacific High Seas Forecast",
        "summary": "NOAA NHC/OPC high seas warnings, wind fields, and significant wave heights for the eastern Pacific (HSFEP2/METAREA XII).",
        "urls": [
            "https://tgftp.nws.noaa.gov/data/raw/fz/fzpn03.knhc.hsf.ep2.txt",
            "https://tgftp.nws.noaa.gov/data/raw/fz/fzpn02.kwbc.hsf.epi.txt",
        ],
    },
    {
        "id": "OPC_ATL_HIGH_SEAS",
        "category": "HIGH SEAS",
        "region": "North Atlantic",
        "title": "North Atlantic High Seas Forecast",
        "summary": "NOAA OPC synoptic warnings, gales, and sea state forecast covering the North Atlantic basin (HSFAT1).",
        "urls": [
            "https://tgftp.nws.noaa.gov/data/raw/fz/fznt01.kwbc.hsf.at1.txt",
            "https://ocean.weather.gov/shtml/NFDHSFAT1.txt",
        ],
    },
    {
        "id": "NWS_OFFSHORE_CA",
        "category": "OFFSHORE",
        "region": "California Coast (PZ6)",
        "title": "California Offshore Waters PZ6",
        "summary": "NOAA OPC offshore forecast 60-250 NM off California: winds, seas, and marine warnings (OFFPZ6).",
        "urls": [
            "https://tgftp.nws.noaa.gov/data/raw/fz/fzpn26.kwbc.off.pz6.txt",
        ],
    },
    {
        "id": "NWS_OFFSHORE_NW",
        "category": "OFFSHORE",
        "region": "Pacific Northwest (PZ5)",
        "title": "Washington & Oregon Offshore Waters PZ5",
        "summary": "NOAA OPC offshore forecast for Washington and Oregon waters 60-250 NM offshore including swells and gale warnings (OFFPZ5).",
        "urls": [
            "https://tgftp.nws.noaa.gov/data/raw/fz/fzpn25.kwbc.off.pz5.txt",
        ],
    },
    {
        "id": "NWS_OFFSHORE_NE",
        "category": "OFFSHORE",
        "region": "New England (NT1)",
        "title": "New England Offshore Waters NT1",
        "summary": "NOAA OPC offshore waters forecast for New England out to the Hague Line and 1000 fm slope (OFFNT1).",
        "urls": [
            "https://tgftp.nws.noaa.gov/data/raw/fz/fznt21.kwbc.off.nt1.txt",
        ],
    },
    {
        "id": "NWS_OFFSHORE_GULF",
        "category": "OFFSHORE",
        "region": "Gulf of Mexico (NT4)",
        "title": "Gulf of Mexico Offshore Waters NT4",
        "summary": "NHC/TAFB offshore marine forecast covering the Gulf of Mexico / Gulf of America (OFFNT4).",
        "urls": [
            "https://tgftp.nws.noaa.gov/data/raw/fz/fznt24.knhc.off.nt4.txt",
        ],
    },
    {
        "id": "NHC_TROPICAL_ATL",
        "category": "TROPICAL",
        "region": "Atlantic Basin",
        "title": "NHC Atlantic Tropical Weather Outlook",
        "summary": "NHC 2-day and 7-day tropical cyclone formation outlook for the Atlantic, Caribbean, and Gulf.",
        "urls": [
            "https://tgftp.nws.noaa.gov/data/raw/ab/abnt20.knhc.two.at.txt",
        ],
    },
    {
        "id": "NHC_TROPICAL_EPAC",
        "category": "TROPICAL",
        "region": "East Pacific Basin",
        "title": "NHC East Pacific Tropical Weather Outlook",
        "summary": "NHC 2-day and 7-day tropical disturbance formation probabilities for the eastern North Pacific.",
        "urls": [
            "https://tgftp.nws.noaa.gov/data/raw/ab/abpz20.knhc.two.ep.txt",
        ],
    },
    {
        "id": "SWPC_3DAY_FORECAST",
        "category": "SPACE WX",
        "region": "Global HF / Geomagnetic",
        "title": "NOAA SWPC 3-Day Solar & Geomagnetic Forecast",
        "summary": "3-day planetary Kp forecast, solar radiation storm probabilities, and HF radio blackout outlook.",
        "urls": [
            "https://services.swpc.noaa.gov/text/3-day-forecast.txt",
        ],
    },
]

_CATALOG_BY_ID: dict[str, dict[str, Any]] = {entry["id"]: entry for entry in WINLINK_CATALOG}


def _cache_path(product_id: str) -> Path:
    return WINLINK_CACHE_DIR / f"{product_id}.json"


def _read_cache(product_id: str) -> dict[str, Any] | None:
    path = _cache_path(product_id)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("body"), str):
            return data
    except Exception:
        return None
    return None


def _write_cache_atomic(product_id: str, payload: dict[str, Any]) -> None:
    WINLINK_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    target = _cache_path(product_id)
    fd, tmp_name = tempfile.mkstemp(prefix=".winlink_", suffix=".json", dir=str(WINLINK_CACHE_DIR))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2)
        os.replace(str(tmp_path), str(target))
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _parse_iso_age_s(iso_ts: str | None, fallback_path: Path | None = None) -> float:
    if iso_ts:
        try:
            s = iso_ts.strip()
            if s.endswith(("Z", "z")):
                s = s[:-1] + "+00:00"
            dt = datetime.fromisoformat(s)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return max(0.0, (datetime.now(timezone.utc) - dt).total_seconds())
        except Exception:
            pass
    if fallback_path is not None and fallback_path.exists():
        try:
            return max(0.0, time.time() - fallback_path.stat().st_mtime)
        except OSError:
            pass
    return float("inf")


def _tx_seconds(num_bytes: int, bps: float) -> float:
    if num_bytes <= 0 or bps <= 0.0:
        return 0.0
    return round((num_bytes * 8.0) / bps, 2)


def _compute_text_metrics(body: str) -> dict[str, Any]:
    raw = body.encode("utf-8")
    if not raw:
        return {
            "raw_bytes": 0,
            "zlib_bytes": 0,
            "compression_ratio": 0.0,
            "tx_time_s_4kbps": 0.0,
            "tx_time_s_2400bps": 0.0,
            "tx_time_s_1200bps": 0.0,
        }
    comp = zlib.compress(raw, level=9)
    raw_len = len(raw)
    comp_len = len(comp)
    return {
        "raw_bytes": raw_len,
        "zlib_bytes": comp_len,
        "compression_ratio": round(raw_len / max(1, comp_len), 2),
        "tx_time_s_4kbps": _tx_seconds(comp_len, TX_BPS_4KBPS),
        "tx_time_s_2400bps": _tx_seconds(comp_len, TX_BPS_2400),
        "tx_time_s_1200bps": _tx_seconds(comp_len, TX_BPS_1200),
    }


def list_winlink_catalog() -> list[dict[str, Any]]:
    """Return curated NOAA text products annotated with offline disk-cache metadata."""
    out: list[dict[str, Any]] = []
    for item in WINLINK_CATALOG:
        cached_data = _read_cache(item["id"])
        cached_at: str | None = None
        if cached_data is not None:
            raw_ts = cached_data.get("fetched_at")
            if isinstance(raw_ts, str) and raw_ts:
                cached_at = raw_ts
            else:
                path = _cache_path(item["id"])
                try:
                    cached_at = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).isoformat()
                except OSError:
                    cached_at = None
        out.append(
            {
                "id": item["id"],
                "category": item["category"],
                "region": item["region"],
                "title": item["title"],
                "summary": item["summary"],
                "urls": list(item["urls"]),
                "cached": cached_data is not None,
                "cached_at": cached_at,
            }
        )
    return out


async def fetch_winlink_product(
    product_id: str,
    client: httpx.AsyncClient | None = None,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Fetch a curated NOAA marine/tropical/space-wx bulletin with atomic offline disk cache."""
    pid = (product_id or "").strip().upper()
    item = _CATALOG_BY_ID.get(pid)
    if item is None:
        raise ValueError(f"Unknown Winlink product id: {product_id!r}")

    cached_data = _read_cache(pid)
    cache_file = _cache_path(pid)
    if (
        not force_refresh
        and cached_data is not None
        and _parse_iso_age_s(cached_data.get("fetched_at"), cache_file) < CACHE_TTL_S
    ):
        body = cached_data["body"]
        return {
            "id": item["id"],
            "category": item["category"],
            "region": item["region"],
            "title": item["title"],
            "summary": item["summary"],
            "source_url": cached_data.get("source_url") or item["urls"][0],
            "fetched_at": cached_data.get("fetched_at"),
            "body": body,
            "from_cache": True,
            "cached": True,
            "ok": True,
            **_compute_text_metrics(body),
        }

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=12.0, headers=HEADERS, follow_redirects=True)

    last_error: str | None = None
    try:
        for url in item["urls"]:
            try:
                resp = await client.get(url, timeout=12.0)
                if resp.status_code != 200:
                    last_error = f"HTTP {resp.status_code} from {url}"
                    continue
                text = resp.text.replace("\r\n", "\n").replace("\r", "\n").strip()
                lower_head = text[:256].lstrip().lower()
                ctype = (resp.headers.get("content-type") or "").lower()
                if not text or len(text) < 20:
                    last_error = f"Empty response from {url}"
                    continue
                if "text/html" in ctype and (lower_head.startswith("<!doctype") or lower_head.startswith("<html")):
                    last_error = f"Unexpected HTML error page from {url}"
                    continue

                fetched_at = datetime.now(timezone.utc).isoformat()
                disk_record = {
                    "id": item["id"],
                    "title": item["title"],
                    "region": item["region"],
                    "category": item["category"],
                    "source_url": url,
                    "fetched_at": fetched_at,
                    "body": text,
                }
                try:
                    _write_cache_atomic(pid, disk_record)
                    cached_ok = True
                except Exception:
                    cached_ok = False

                return {
                    **disk_record,
                    "summary": item["summary"],
                    "from_cache": False,
                    "cached": cached_ok,
                    "ok": True,
                    **_compute_text_metrics(text),
                }
            except Exception as exc:
                last_error = f"{type(exc).__name__}: {exc}"
                continue
    finally:
        if close_client:
            await client.aclose()

    # Offline / upstream failure fallback: serve cached disk copy transparently
    if cached_data is not None:
        body = cached_data["body"]
        return {
            "id": item["id"],
            "category": item["category"],
            "region": item["region"],
            "title": item["title"],
            "summary": item["summary"],
            "source_url": cached_data.get("source_url") or item["urls"][0],
            "fetched_at": cached_data.get("fetched_at"),
            "body": body,
            "from_cache": True,
            "cached": True,
            "stale": True,
            "ok": True,
            "error": last_error or "Upstream unreachable; served cached bulletin.",
            **_compute_text_metrics(body),
        }

    return {
        "id": item["id"],
        "category": item["category"],
        "region": item["region"],
        "title": item["title"],
        "summary": item["summary"],
        "source_url": item["urls"][0],
        "fetched_at": None,
        "body": "",
        "from_cache": False,
        "cached": False,
        "ok": False,
        "error": last_error or "All NOAA bulletin endpoints failed and no offline cache exists.",
        **_compute_text_metrics(""),
    }


def _norm_lon(lon: float) -> float:
    if -180.0 <= lon <= 180.0:
        return lon
    return ((lon + 180.0) % 360.0) - 180.0


def _normalize_bounds(
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    min_span: float = 0.5,
) -> tuple[float, float, float, float, float, float]:
    """Validate and normalize geographic bounding box.

    Returns `(lat_min, lat_max, lon_min, lon_max, lon_max_unwrapped, lon_span)`.
    Preserves antimeridian crossings when `lon_min - lon_max > 180`.
    """
    vals = (float(lat_min), float(lat_max), float(lon_min), float(lon_max))
    if not all(math.isfinite(v) for v in vals):
        raise ValueError("Bounding box coordinates must be finite numbers.")
    la0, la1, lo0, lo1 = vals
    la0 = max(-90.0, min(90.0, la0))
    la1 = max(-90.0, min(90.0, la1))
    if la1 < la0:
        la0, la1 = la1, la0
    if (la1 - la0) < 0.01:
        if la0 + min_span <= 90.0:
            la1 = la0 + min_span
        else:
            la0 = max(-90.0, la1 - min_span)

    lo0 = _norm_lon(lo0)
    lo1 = _norm_lon(lo1)
    if lo1 < lo0:
        if (lo0 - lo1) > 180.0:
            # Antimeridian crossing (e.g. 170E to 170W)
            lo1_unwrapped = lo1 + 360.0
            lon_span = lo1_unwrapped - lo0
        else:
            lo0, lo1 = lo1, lo0
            lo1_unwrapped = lo1
            lon_span = lo1 - lo0
    else:
        lo1_unwrapped = lo1
        lon_span = lo1 - lo0

    if lon_span < 0.01:
        lo1_unwrapped = lo0 + min_span
        lo1 = _norm_lon(lo1_unwrapped)
        lon_span = min_span

    return la0, la1, lo0, lo1, lo1_unwrapped, lon_span


def _fmt_num(val: float, max_decimals: int = 2) -> str:
    if abs(val - round(val)) < 1e-6:
        return str(int(round(val)))
    text = f"{val:.{max_decimals}f}".rstrip("0").rstrip(".")
    return text if text != "-0" else "0"


def _fmt_lat(lat: float) -> str:
    hemi = "N" if lat >= 0.0 else "S"
    return f"{_fmt_num(abs(lat))}{hemi}"


def _fmt_lon(lon: float) -> str:
    wrapped = _norm_lon(lon)
    hemi = "E" if wrapped >= 0.0 else "W"
    return f"{_fmt_num(abs(wrapped))}{hemi}"


def build_saildocs_query(
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    res_deg: float = 0.5,
    hours: Sequence[int] = SAILDOCS_DEFAULT_HOURS,
    fields: Sequence[str] = SAILDOCS_DEFAULT_FIELDS,
) -> dict[str, Any]:
    """Compose a canonical Saildocs HF GRIB request with exact grid sizing and airtime estimates."""
    res_f = float(res_deg)
    if not math.isfinite(res_f) or res_f <= 0.0:
        raise ValueError("res_deg must be a positive finite number.")
    res_clamped = max(0.25, min(5.0, res_f))

    la0, la1, lo0, lo1, _lo1_unwrapped, lon_span = _normalize_bounds(
        lat_min, lat_max, lon_min, lon_max, min_span=res_clamped
    )
    lat_span = la1 - la0

    norm_hours = sorted({max(0, min(384, int(h))) for h in hours})
    if not norm_hours:
        raise ValueError("At least one forecast hour is required.")

    norm_fields: list[str] = []
    seen_fields: set[str] = set()
    for raw_f in fields:
        tok = "".join(ch for ch in str(raw_f).strip().upper() if ch.isalnum() or ch == "_")
        if tok and tok not in seen_fields:
            seen_fields.add(tok)
            norm_fields.append(tok)
    if not norm_fields:
        raise ValueError("At least one valid GRIB field token is required.")

    res_str = _fmt_num(res_clamped, max_decimals=2)
    hours_str = ",".join(str(h) for h in norm_hours)
    fields_str = ",".join(norm_fields)
    saildocs_cmd = (
        f"send gfs:{_fmt_lat(la0)},{_fmt_lat(la1)},{_fmt_lon(lo0)},{_fmt_lon(lo1)}"
        f"|{res_str},{res_str}|{hours_str}|{fields_str}"
    )

    ny = max(2, int(round(lat_span / res_clamped)) + 1)
    nx = max(2, int(round(lon_span / res_clamped)) + 1)
    grid_points = ny * nx

    # GRIB2 estimate: 128 B message header + ~1.15 B/pt packed data per scalar component (WIND = U + V).
    num_components = sum(2 if f == "WIND" else 1 for f in norm_fields)
    est_grib_bytes = int(round(len(norm_hours) * num_components * (128.0 + grid_points * 1.15)))

    # wx_grid_v2 estimate: exact struct sizes from wx_bundle.py (23 B hdr + 36 B T1 + 14 B syn hdr
    # + 4 B/cell capped at 13x17 + 1 B count + ~2*7 B centers) + 12 B WX2Z/CRC32 wrapper.
    # Measured zlib-9 compressed/raw ratio on real GFS Tier 3 grids is ~0.60 (ocean) to ~0.79 (coastal).
    v2_ny = min(ny, 13)
    v2_nx = min(nx, 17)
    v2_raw_per_frame = 23 + 36 + 14 + (4 * v2_ny * v2_nx) + 1 + (2 * 7)
    est_v2_single = 12 + int(round(v2_raw_per_frame * 0.72))
    # Subsequent forecast hours share header/grid layout and compress slightly tighter when bundled.
    est_wx_grid_v2_bytes = est_v2_single + max(0, len(norm_hours) - 1) * int(round(est_v2_single * 0.85))
    est_compression_ratio = round(est_grib_bytes / max(1, est_wx_grid_v2_bytes), 2)

    v2_4k = _tx_seconds(est_wx_grid_v2_bytes, TX_BPS_4KBPS)
    v2_2400 = _tx_seconds(est_wx_grid_v2_bytes, TX_BPS_2400)
    v2_1200 = _tx_seconds(est_wx_grid_v2_bytes, TX_BPS_1200)
    grib_4k = _tx_seconds(est_grib_bytes, TX_BPS_4KBPS)
    grib_2400 = _tx_seconds(est_grib_bytes, TX_BPS_2400)
    grib_1200 = _tx_seconds(est_grib_bytes, TX_BPS_1200)

    return {
        "saildocs_cmd": saildocs_cmd,
        "saildocs_to": SAILDOCS_TO,
        "saildocs_subject": "GRIB",
        "model": "GFS",
        "bounds": {
            "lat_min": round(la0, 4),
            "lat_max": round(la1, 4),
            "lon_min": round(lo0, 4),
            "lon_max": round(lo1, 4),
        },
        "res_deg": res_clamped,
        "hours": norm_hours,
        "fields": norm_fields,
        "ny": ny,
        "nx": nx,
        "grid_points": grid_points,
        "v2_grid_dims": [v2_ny, v2_nx],
        "est_grib_bytes": est_grib_bytes,
        "est_wx_grid_v2_bytes": est_wx_grid_v2_bytes,
        "est_compression_ratio": est_compression_ratio,
        "tx_time_s_4kbps": v2_4k,
        "tx_time_s_2400bps": v2_2400,
        "tx_time_s_1200bps": v2_1200,
        "grib_tx_time_s_4kbps": grib_4k,
        "grib_tx_time_s_2400bps": grib_2400,
        "grib_tx_time_s_1200bps": grib_1200,
        "airtime": {
            "fireball_mcs6_4070bps": {"grib_s": grib_4k, "v2_s": v2_4k},
            "vara_hf_2400bps": {"grib_s": grib_2400, "v2_s": v2_2400},
            "robust_mcs2_1200bps": {"grib_s": grib_1200, "v2_s": v2_1200},
        },
    }


async def fulfill_grib_request(
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    fhr: int = 0,
    from_callsign: str = "W1AW-10",
    station_name: str | None = None,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Slice local NOAA GFS 0.25° for any requested box and encode a CRC-32 verified `wx_grid_v2` frame."""
    la0, la1, lo0, lo1, lo1_unwrapped, _lon_span = _normalize_bounds(lat_min, lat_max, lon_min, lon_max)
    gfs_la0 = max(-85.0, min(85.0, la0))
    gfs_la1 = max(-85.0, min(85.0, la1))
    if gfs_la1 <= gfs_la0:
        gfs_la1 = min(85.0, gfs_la0 + 0.5)

    fhr_norm = gfs_global.normalize_fhr(fhr)
    gfs_state = await gfs_global.ensure_global_gfs(client, fhr=fhr_norm)
    if gfs_state is None:
        raise RuntimeError(
            "Local GFS 0.25° global grid unavailable (eccodes missing or offline with empty gfs_cache)."
        )

    center_lat = 0.5 * (gfs_la0 + gfs_la1)
    center_lon = _norm_lon(0.5 * (lo0 + lo1_unwrapped))
    grid_sq = latlon_to_maidenhead(center_lat, center_lon, precision=6)
    callsign = (from_callsign or "W1AW-10").strip().upper()
    station_label = (station_name or "").strip() or f"GFS BOX {grid_sq}"

    sl = gfs_global.slice_gfs_region(
        gfs_state,
        lat_min=gfs_la0,
        lat_max=gfs_la1,
        lon_min=lo0,
        lon_max=lo1_unwrapped,
        barb_ny=13,
        barb_nx=17,
    )
    center_obs = gfs_global.sample_gfs_point(gfs_state, center_lat, center_lon)

    b_lats = sl["barb_lats"]
    b_lons = sl["barb_lons"]
    b_press = sl["barb_pressure"]
    b_temp = sl["barb_temp"]
    b_u = sl["barb_u"]
    b_v = sl["barb_v"]

    wind_barbs: list[dict[str, Any]] = []
    for j, lt in enumerate(b_lats):
        for i, ln in enumerate(b_lons):
            u = b_u[j][i]
            v = b_v[j][i]
            spd = math.hypot(u, v)
            wdir = (math.degrees(math.atan2(-u, -v)) + 360.0) % 360.0 if spd > 0.1 else 0.0
            wind_barbs.append(
                {
                    "lat": round(lt, 3),
                    "lon": round(_norm_lon(ln), 3),
                    "speed_kt": round(spd, 1),
                    "dir_deg": round(wdir, 0),
                    "pressure_hpa": round(b_press[j][i], 1),
                    "temp_c": round(b_temp[j][i], 1),
                }
            )

    centers = synoptic._find_pressure_centers(b_lats, b_lons, b_press, min_prominence=0.35)

    weather_pkt: dict[str, Any] = {
        "fetched_at": sl["valid_time"],
        "location": {
            "name": station_label,
            "lat": center_obs["lat"],
            "lon": center_obs["lon"],
            "grid": grid_sq,
            "icao": "GFS",
        },
        "current": {
            "temp_c": center_obs["temp_c"],
            "baro_hpa": center_obs["pressure_hpa"],
            "wind_dir_deg": center_obs["wind_dir_deg"],
            "wind_dir_card": center_obs["wind_dir_card"],
            "wind_kt": center_obs["wind_kt"],
            "condition_abbr": "GRIB",
        },
        "alerts": [],
        "grid_48h": [],
    }
    synoptic_pkt: dict[str, Any] = {
        "wind_barbs": wind_barbs,
        "centers": centers,
    }
    v2_binary = wx_bundle.encode_wx_grid_v2(weather_pkt, {}, synoptic_pkt)

    query_meta = build_saildocs_query(
        gfs_la0,
        gfs_la1,
        lo0,
        lo1,
        res_deg=0.5,
        hours=(fhr_norm,),
        fields=SAILDOCS_DEFAULT_FIELDS,
    )

    return {
        "saildocs_cmd": query_meta["saildocs_cmd"],
        "from_callsign": callsign,
        "station_name": station_label,
        "fhr": fhr_norm,
        "valid_time": sl["valid_time"],
        "cycle_label": sl["cycle_label"],
        "bounds": {
            "lat_min": round(gfs_la0, 4),
            "lat_max": round(gfs_la1, 4),
            "lon_min": round(lo0, 4),
            "lon_max": round(lo1, 4),
        },
        "center_obs": center_obs,
        "v2_binary": v2_binary,
    }
