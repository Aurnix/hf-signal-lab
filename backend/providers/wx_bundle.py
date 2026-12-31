"""Canonical compact Weather Bundle (`wx_bundle_v1`) + quantized binary HF broadcast codec (`wx_grid_v2`).

`wx_grid_v2` wire frame (all multi-byte integers big-endian / network order):

    Wrapper:
        b"WX2Z" | uint16 len(raw_body) | uint16 len(comp_body) | zlib(raw_body, level=9) | uint32 crc32(raw_body)

    raw_body:
        Header : b"WX2" | uint8 version (2) | uint8 flags
                 (bit0=has_f48, bit1=has_syn_grid, bit2=has_alerts, bit3=has_marine)
                 | uint32 unix_ts | int16 lat*100 | int16 lon*100
                 | char[6] Maidenhead | char[4] ICAO
        Tier 1 : point obs + space weather (36 B fixed)
        Alerts : optional (flag bit2): uint8 count + per-alert {severity u8, event char[16], expires u32}
        Tier 2 : optional (flag bit0): uint8 count + per-slot 15 B
                 {temp_c i16*10, wind_kt u8, wind_dir_16 u8, precip_prob u8, cond char[4], label char[6]}
        Tier 3 : optional (flag bit1): bounds (4 x int16*100), ny u8, nx u8,
                 min_p_hpa u16*10, min_t_c i16*10, pressure deltas u8 (0.25 hPa step),
                 temp deltas u8 (0.5 C step), u_kt i8 (2 kt step), v_kt i8 (2 kt step),
                 centers (u8 count + {type char[1], lat i16*100, lon i16*100, hpa u16*10})
        Marine : optional (flag bit3): 10 B fixed
                 {wave_m u16*10, swell_m u16*10, swell_period_s u16*10, swell_dir_deg u16, sst_c i16*10}
"""
from __future__ import annotations

import base64
import json
import math
import struct
import time
import zlib
from datetime import datetime, timezone
from typing import Any

WX_GRID_V2_VERSION = 2
_WX2_MAGIC_HEADER = b"WX2"
_WX2_MAGIC_WRAP = b"WX2Z"
_WX2_FLAG_HAS_F48 = 0x01
_WX2_FLAG_HAS_SYN = 0x02
_WX2_FLAG_HAS_ALERTS = 0x04
_WX2_FLAG_MARINE = 0x08
_WX2_HEADER_STRUCT = struct.Struct(">3sBBIhh6s4s")
_WX2_TIER1_STRUCT = struct.Struct(">hhhBHhHBBBHHB4sHHBHHH")
_WX2_TIER2_ROW_STRUCT = struct.Struct(">hBBB4s6s")
_WX2_ALERT_STRUCT = struct.Struct(">B16sI")
_WX2_SYN_HEADER_STRUCT = struct.Struct(">hhhhBBHh")
_WX2_CENTER_STRUCT = struct.Struct(">chhH")
_WX2_MARINE_STRUCT = struct.Struct(">HHHHh")
_WX2_MAX_F48_SLOTS = 16
_WX2_MAX_GRID_LAT = 13
_WX2_MAX_GRID_LON = 17
_WX2_MAX_CENTERS = 4
_WX2_MAX_ALERTS = 4
_WX2_NONE_I16 = -32768
_WX2_UNL_U16 = 65535
_WX2_TX_BPS_4KBPS = 4070.0  # Legacy comparison profile, independent of current modem MCS
_WX2_TX_BPS_1200 = 1200.0  # robust MCS 2 fallback

_FLIGHT_CATS = ("VFR", "MVFR", "IFR", "LIFR", "UNK")
_FLIGHT_CAT_TO_INT = {name: idx for idx, name in enumerate(_FLIGHT_CATS)}
_COMPASS_16 = (
    "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
    "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
)
_COMPASS_16_INDEX = {name: idx for idx, name in enumerate(_COMPASS_16)}
_BAND_ORDER = ("80m", "40m", "30m", "20m", "15m", "10m")
_BAND_STATUS_TO_INT = {"POOR": 1, "FAIR": 2, "GOOD": 3, "OPEN": 3}
_BAND_INT_TO_STATUS = {0: "UNK", 1: "POOR", 2: "FAIR", 3: "GOOD"}
_SEVERITY_TO_INT = {"minor": 1, "moderate": 2, "severe": 3, "extreme": 4}
_SEVERITY_INT_TO_STR = {0: "UNKNOWN", 1: "MINOR", 2: "MODERATE", 3: "SEVERE", 4: "EXTREME"}


def _wx_num(value: Any) -> float | None:
    """Best-effort finite float conversion; returns None for missing/non-numeric values."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        f = float(value)
        return f if math.isfinite(f) else None
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        try:
            f = float(s)
        except ValueError:
            return None
        return f if math.isfinite(f) else None
    return None


def _wx_i16_scaled(value: Any, scale: float) -> int:
    f = _wx_num(value)
    if f is None:
        return _WX2_NONE_I16
    return max(-32767, min(32767, int(round(f * scale))))


def _wx_u16_scaled(value: Any, scale: float, sentinel: int = _WX2_UNL_U16) -> int:
    f = _wx_num(value)
    if f is None:
        return sentinel
    return max(0, min(65535, int(round(f * scale))))


def _wx_u8_scaled(value: Any, scale: float = 1.0) -> int:
    f = _wx_num(value)
    if f is None:
        return 255
    return max(0, min(254, int(round(f * scale))))


def _wx_ascii(value: Any, length: int) -> bytes:
    raw = b"" if value is None else str(value).encode("ascii", errors="replace")
    return raw[:length].ljust(length, b" ")


def _wx_ascii_decode(raw: bytes) -> str:
    return raw.decode("ascii", errors="replace").strip("\x00 ")


def _wx_wind_dir_deg(value: Any) -> int:
    """Convert numeric degrees or compass cardinal text to uint16 degrees (65535 = missing)."""
    f = _wx_num(value)
    if f is not None:
        return int(round(f)) % 360
    if value is None:
        return _WX2_UNL_U16
    s = str(value).strip().upper()
    if s in _COMPASS_16_INDEX:
        return int(round(_COMPASS_16_INDEX[s] * 22.5)) % 360
    if s in ("CALM", "VRB", "VAR"):
        return 0
    return _WX2_UNL_U16


def _wx_wind_dir_16(value: Any) -> int:
    """Convert numeric degrees or compass cardinal text to 16-point index (255 = missing)."""
    f = _wx_num(value)
    if f is not None:
        return int(round((f % 360.0) / 22.5)) % 16
    if value is None:
        return 255
    s = str(value).strip().upper()
    if s in _COMPASS_16_INDEX:
        return _COMPASS_16_INDEX[s]
    if s in ("CALM", "VRB", "VAR"):
        return 0
    return 255


def _wx_flight_cat(value: Any) -> int:
    if value is None:
        return _FLIGHT_CAT_TO_INT["UNK"]
    s = str(value).strip().upper()
    return _FLIGHT_CAT_TO_INT.get(s, _FLIGHT_CAT_TO_INT["UNK"])


def _wx_ceiling_u16(value: Any) -> int:
    f = _wx_num(value)
    if f is None:
        return _WX2_UNL_U16
    return max(0, min(65534, int(round(f / 100.0))))


def _wx_vis_u16(value: Any) -> int:
    f = _wx_num(value)
    if f is None:
        return _WX2_UNL_U16
    return max(0, min(65534, int(round(f * 10.0))))


def _wx_band_mask(prop: dict[str, Any]) -> int:
    now_map: dict[str, str] = {}
    bands = prop.get("bands")
    if isinstance(bands, list):
        for b in bands:
            if isinstance(b, dict) and b.get("band"):
                now_map[str(b["band"])] = str(b.get("now") or "").strip().upper()
    mask = 0
    for idx, band in enumerate(_BAND_ORDER):
        code = _BAND_STATUS_TO_INT.get(now_map.get(band, ""), 0)
        mask |= (code & 0x03) << (2 * idx)
    return mask


def _wx_severity(value: Any) -> int:
    if value is None:
        return 0
    return _SEVERITY_TO_INT.get(str(value).strip().lower(), 0)


def _wx_unix_ts_optional(value: Any) -> int:
    """Parse unix/ISO timestamp to uint32; returns 0 when missing or unparseable."""
    f = _wx_num(value)
    if f is not None:
        v = int(f)
        return v if 0 <= v <= 0xFFFFFFFF else 0
    if isinstance(value, str) and value.strip():
        s = value.strip()
        if s.endswith(("Z", "z")):
            s = s[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(s)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            v = int(dt.timestamp())
            return v if 0 <= v <= 0xFFFFFFFF else 0
        except Exception:
            return 0
    return 0


def _wx_unix_ts(value: Any) -> int:
    ts = _wx_unix_ts_optional(value)
    return ts if ts > 0 else (int(time.time()) & 0xFFFFFFFF)


def _wx_dec_i16(q: int) -> float | None:
    return None if q == _WX2_NONE_I16 else round(q / 10.0, 2)


def _wx_build_f48_rows(weather: dict[str, Any]) -> list[dict[str, Any]]:
    """Collect up to 16 meteogram slots from `grid_48h`, else sample `hourly` every 3 h."""
    grid = weather.get("grid_48h")
    src: list[Any] = []
    if isinstance(grid, list) and grid:
        src = grid[:_WX2_MAX_F48_SLOTS]
    else:
        hourly = weather.get("hourly")
        if isinstance(hourly, list) and hourly:
            for idx in range(0, len(hourly), 3):
                if len(src) >= _WX2_MAX_F48_SLOTS:
                    break
                src.append(hourly[idx])
    rows: list[dict[str, Any]] = []
    for r in src:
        if not isinstance(r, dict):
            continue
        label = r.get("label")
        if not label:
            off = _wx_num(r.get("offset_h"))
            label = f"+{int(off):02d}h" if off is not None else ""
        wdir = r.get("wind_dir_deg")
        if wdir is None:
            wdir = r.get("wind_dir_card")
        rows.append(
            {
                "label": label,
                "temp_c": r.get("temp_c"),
                "wind_kt": r.get("wind_kt"),
                "wind_dir": wdir,
                "precip_prob": r.get("precip_prob"),
                "condition_abbr": r.get("condition_abbr"),
            }
        )
    return rows


def _wx_select_evenly(keys: list[float], cap: int) -> list[float]:
    if len(keys) <= cap:
        return keys
    if cap <= 1:
        return [keys[0]]
    return [keys[int(round(i * (len(keys) - 1) / (cap - 1)))] for i in range(cap)]


def _wx_nearest_index(sorted_vals: list[float], x: float) -> int:
    if len(sorted_vals) == 1:
        return 0
    lo, hi = 0, len(sorted_vals) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if sorted_vals[mid] < x:
            lo = mid + 1
        else:
            hi = mid
    if lo > 0 and abs(sorted_vals[lo - 1] - x) <= abs(sorted_vals[lo] - x):
        return lo - 1
    return lo


def _wx_fill_grid(
    sums: list[list[float]],
    cnts: list[list[int]],
    ny: int,
    nx: int,
    default: float,
) -> list[list[float]]:
    """Average accumulated sums per cell, then fill empty cells from neighbors (fallback: mean)."""
    grid: list[list[float | None]] = [
        [(sums[j][i] / cnts[j][i]) if cnts[j][i] > 0 else None for i in range(nx)]
        for j in range(ny)
    ]
    known = [v for row in grid for v in row if v is not None]
    mean = (sum(known) / len(known)) if known else default
    for _ in range(ny * nx):
        if all(v is not None for row in grid for v in row):
            break
        nxt = [row[:] for row in grid]
        changed = False
        for j in range(ny):
            for i in range(nx):
                if grid[j][i] is not None:
                    continue
                nbrs: list[float] = []
                if j > 0 and grid[j - 1][i] is not None:
                    nbrs.append(grid[j - 1][i])  # type: ignore[arg-type]
                if j + 1 < ny and grid[j + 1][i] is not None:
                    nbrs.append(grid[j + 1][i])  # type: ignore[arg-type]
                if i > 0 and grid[j][i - 1] is not None:
                    nbrs.append(grid[j][i - 1])  # type: ignore[arg-type]
                if i + 1 < nx and grid[j][i + 1] is not None:
                    nbrs.append(grid[j][i + 1])  # type: ignore[arg-type]
                if nbrs:
                    nxt[j][i] = sum(nbrs) / len(nbrs)
                    changed = True
        grid = nxt
        if not changed:
            break
    return [[(v if v is not None else mean) for v in row] for row in grid]


def _wx_resample_synoptic(synoptic: dict[str, Any] | None) -> dict[str, Any] | None:
    """Reconstruct a compact regular <=13x17 grid from synoptic `wind_barbs` + `bounds`."""
    if not isinstance(synoptic, dict):
        return None
    barbs = synoptic.get("wind_barbs")
    if not isinstance(barbs, list) or not barbs:
        return None

    pts: list[tuple[float, float, float | None, float | None, float, float]] = []
    for b in barbs:
        if not isinstance(b, dict):
            continue
        lat = _wx_num(b.get("lat"))
        lon = _wx_num(b.get("lon"))
        if lat is None or lon is None:
            continue
        spd = _wx_num(b.get("speed_kt"))
        spd = max(0.0, spd if spd is not None else 0.0)
        ddir = _wx_num(b.get("dir_deg"))
        ddir = ddir if ddir is not None else 0.0
        rad = math.radians(ddir)
        # Meteorological vector convention: wind blowing FROM dir_deg (matches synoptic.py)
        u = -spd * math.sin(rad)
        v = -spd * math.cos(rad)
        p = _wx_num(b.get("pressure_hpa"))
        t = _wx_num(b.get("temp_c"))
        pts.append((lat, lon, p, t, u, v))
    if not pts:
        return None

    lat_keys = sorted({round(p[0], 3) for p in pts})
    lon_keys = sorted({round(p[1], 3) for p in pts})
    t_lats = _wx_select_evenly(lat_keys, _WX2_MAX_GRID_LAT)
    t_lons = _wx_select_evenly(lon_keys, _WX2_MAX_GRID_LON)
    ny, nx = len(t_lats), len(t_lons)

    p_sum = [[0.0] * nx for _ in range(ny)]
    p_cnt = [[0] * nx for _ in range(ny)]
    t_sum = [[0.0] * nx for _ in range(ny)]
    t_cnt = [[0] * nx for _ in range(ny)]
    u_sum = [[0.0] * nx for _ in range(ny)]
    v_sum = [[0.0] * nx for _ in range(ny)]
    uv_cnt = [[0] * nx for _ in range(ny)]

    for lat, lon, p, t, u, v in pts:
        j = _wx_nearest_index(t_lats, round(lat, 3))
        i = _wx_nearest_index(t_lons, round(lon, 3))
        if p is not None:
            p_sum[j][i] += p
            p_cnt[j][i] += 1
        if t is not None:
            t_sum[j][i] += t
            t_cnt[j][i] += 1
        u_sum[j][i] += u
        v_sum[j][i] += v
        uv_cnt[j][i] += 1

    pressure = _wx_fill_grid(p_sum, p_cnt, ny, nx, 1013.2)
    temp = _wx_fill_grid(t_sum, t_cnt, ny, nx, 10.0)
    u_grid = _wx_fill_grid(u_sum, uv_cnt, ny, nx, 0.0)
    v_grid = _wx_fill_grid(v_sum, uv_cnt, ny, nx, 0.0)

    centers: list[dict[str, Any]] = []
    raw_centers = synoptic.get("centers")
    if isinstance(raw_centers, list):
        for c in raw_centers:
            if len(centers) >= _WX2_MAX_CENTERS:
                break
            if not isinstance(c, dict):
                continue
            ctype = str(c.get("type") or "").strip().upper()[:1]
            if ctype not in ("H", "L"):
                continue
            clat = _wx_num(c.get("lat"))
            clon = _wx_num(c.get("lon"))
            chpa = _wx_num(c.get("hpa"))
            if clat is None or clon is None or chpa is None:
                continue
            centers.append({"type": ctype, "lat": clat, "lon": clon, "hpa": chpa})

    return {
        "bounds": (
            round(t_lats[0], 2),
            round(t_lats[-1], 2),
            round(t_lons[0], 2),
            round(t_lons[-1], 2),
        ),
        "ny": ny,
        "nx": nx,
        "lats": t_lats,
        "lons": t_lons,
        "pressure": pressure,
        "temp": temp,
        "u": u_grid,
        "v": v_grid,
        "centers": centers,
    }


def encode_wx_grid_v2(
    weather: dict[str, Any],
    space_wx: dict[str, Any],
    synoptic: dict[str, Any] | None = None,
    marine: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Pack Tiers 1-3 (plus optional 10-byte Marine block) into the `wx_grid_v2` wire frame."""
    weather = weather if isinstance(weather, dict) else {}
    space_wx = space_wx if isinstance(space_wx, dict) else {}

    loc = weather.get("location") if isinstance(weather.get("location"), dict) else {}
    cur = weather.get("current") if isinstance(weather.get("current"), dict) else {}
    metar = weather.get("metar") if isinstance(weather.get("metar"), dict) else {}
    alerts = weather.get("alerts") if isinstance(weather.get("alerts"), list) else []
    prop = space_wx.get("propagation") if isinstance(space_wx.get("propagation"), dict) else {}

    ts = _wx_unix_ts(weather.get("fetched_at"))
    lat = _wx_num(loc.get("lat")) or 0.0
    lon = _wx_num(loc.get("lon")) or 0.0
    lat_q = max(-32768, min(32767, int(round(lat * 100))))
    lon_q = max(-32768, min(32767, int(round(lon * 100))))
    grid_bytes = _wx_ascii(loc.get("grid"), 6)
    icao_bytes = _wx_ascii(metar.get("icao") or loc.get("icao"), 4)

    flags = 0

    # ---- Tier 1: point obs + space weather (fixed 35 B) ----
    wind_dir_src = cur.get("wind_dir_deg")
    if wind_dir_src is None:
        wind_dir_src = cur.get("wind_dir_card")
    tier1 = _WX2_TIER1_STRUCT.pack(
        _wx_i16_scaled(cur.get("temp_c"), 10.0),
        _wx_i16_scaled(cur.get("dewp_c"), 10.0),
        _wx_i16_scaled(cur.get("feels_c"), 10.0),
        _wx_u8_scaled(cur.get("humidity")),
        _wx_u16_scaled(cur.get("baro_hpa"), 10.0, sentinel=0),
        _wx_i16_scaled(cur.get("baro_trend_3h"), 10.0),
        _wx_wind_dir_deg(wind_dir_src),
        _wx_u8_scaled(cur.get("wind_kt")),
        _wx_u8_scaled(cur.get("gust_kt")),
        _wx_u8_scaled(cur.get("precip_prob")),
        _wx_ceiling_u16(cur.get("ceiling_ft")),
        _wx_vis_u16(cur.get("visibility_sm")),
        _wx_flight_cat(cur.get("flight_cat")),
        _wx_ascii(cur.get("condition_abbr"), 4),
        _wx_u16_scaled(space_wx.get("sfi"), 10.0, sentinel=0),
        _wx_u16_scaled(space_wx.get("sunspots"), 1.0),
        _wx_u8_scaled(space_wx.get("kp"), 10.0),
        _wx_u16_scaled(space_wx.get("a_index"), 1.0),
        _wx_u16_scaled(prop.get("muf_mhz"), 10.0, sentinel=0),
        _wx_band_mask(prop),
    )

    # ---- Alerts block (optional, flag bit2) ----
    alert_parts: list[bytes] = []
    for a in alerts[:_WX2_MAX_ALERTS]:
        if not isinstance(a, dict):
            continue
        alert_parts.append(
            _WX2_ALERT_STRUCT.pack(
                _wx_severity(a.get("severity")),
                _wx_ascii(a.get("event"), 16),
                _wx_unix_ts_optional(a.get("expires")),
            )
        )
    alerts_block = b""
    if alert_parts:
        flags |= _WX2_FLAG_HAS_ALERTS
        alerts_block = struct.pack(">B", len(alert_parts)) + b"".join(alert_parts)

    # ---- Tier 2: 48 h meteogram (optional, flag bit0) ----
    f48_rows = _wx_build_f48_rows(weather)
    tier2 = b""
    if f48_rows:
        flags |= _WX2_FLAG_HAS_F48
        parts2 = [struct.pack(">B", len(f48_rows))]
        for r in f48_rows:
            parts2.append(
                _WX2_TIER2_ROW_STRUCT.pack(
                    _wx_i16_scaled(r["temp_c"], 10.0),
                    _wx_u8_scaled(r["wind_kt"]),
                    _wx_wind_dir_16(r["wind_dir"]),
                    _wx_u8_scaled(r["precip_prob"]),
                    _wx_ascii(r["condition_abbr"], 4),
                    _wx_ascii(r["label"], 6),
                )
            )
        tier2 = b"".join(parts2)

    # ---- Tier 3: synoptic scalar grid (optional, flag bit1) ----
    syn_grid = _wx_resample_synoptic(synoptic)
    tier3 = b""
    grid_dims = [0, 0]
    if syn_grid is not None:
        flags |= _WX2_FLAG_HAS_SYN
        ny, nx = syn_grid["ny"], syn_grid["nx"]
        grid_dims = [ny, nx]
        pressure = syn_grid["pressure"]
        temp = syn_grid["temp"]
        u_grid = syn_grid["u"]
        v_grid = syn_grid["v"]
        flat_p = [pressure[j][i] for j in range(ny) for i in range(nx)]
        flat_t = [temp[j][i] for j in range(ny) for i in range(nx)]
        flat_u = [u_grid[j][i] for j in range(ny) for i in range(nx)]
        flat_v = [v_grid[j][i] for j in range(ny) for i in range(nx)]

        min_p_q = max(0, min(65535, int(round(min(flat_p) * 10.0))))
        min_t_q = max(-32767, min(32767, int(round(min(flat_t) * 10.0))))
        base_p = min_p_q / 10.0
        base_t = min_t_q / 10.0

        p_deltas = bytes(max(0, min(255, int(round((val - base_p) / 0.25)))) for val in flat_p)
        t_deltas = bytes(max(0, min(255, int(round((val - base_t) / 0.5)))) for val in flat_t)
        u_vals = [max(-128, min(127, int(round(val / 2.0)))) for val in flat_u]
        v_vals = [max(-128, min(127, int(round(val / 2.0)))) for val in flat_v]
        n = ny * nx

        lat_min, lat_max, lon_min, lon_max = syn_grid["bounds"]
        parts3 = [
            _WX2_SYN_HEADER_STRUCT.pack(
                max(-32768, min(32767, int(round(lat_min * 100)))),
                max(-32768, min(32767, int(round(lat_max * 100)))),
                max(-32768, min(32767, int(round(lon_min * 100)))),
                max(-32768, min(32767, int(round(lon_max * 100)))),
                ny,
                nx,
                min_p_q,
                min_t_q,
            ),
            p_deltas,
            t_deltas,
            struct.pack(f">{n}b", *u_vals),
            struct.pack(f">{n}b", *v_vals),
            struct.pack(">B", len(syn_grid["centers"])),
        ]
        for c in syn_grid["centers"]:
            parts3.append(
                _WX2_CENTER_STRUCT.pack(
                    c["type"].encode("ascii")[:1],
                    max(-32768, min(32767, int(round(c["lat"] * 100)))),
                    max(-32768, min(32767, int(round(c["lon"] * 100)))),
                    max(0, min(65535, int(round(c["hpa"] * 10)))),
                )
            )
        tier3 = b"".join(parts3)

    # ---- Marine block (optional, flag bit3, 10 B fixed) ----
    marine_block = b""
    if (
        isinstance(marine, dict)
        and marine.get("available")
        and marine.get("wave_health", {}).get("state", "fresh") == "fresh"
        and isinstance(marine.get("current"), dict)
        and marine.get("current")
    ):
        m_cur = marine["current"]
        sdir_src = m_cur.get("swell_dir_deg")
        if sdir_src is None:
            sdir_src = m_cur.get("swell_dir_card")
        flags |= _WX2_FLAG_MARINE
        marine_block = _WX2_MARINE_STRUCT.pack(
            _wx_u16_scaled(m_cur.get("wave_m"), 10.0),
            _wx_u16_scaled(m_cur.get("swell_m"), 10.0),
            _wx_u16_scaled(m_cur.get("swell_period_s"), 10.0),
            _wx_wind_dir_deg(sdir_src),
            _wx_i16_scaled(m_cur.get("sst_c"), 10.0),
        )

    # ---- Header + body + zlib + CRC-32 wrapper ----
    header = _WX2_HEADER_STRUCT.pack(
        _WX2_MAGIC_HEADER,
        WX_GRID_V2_VERSION,
        flags,
        ts,
        lat_q,
        lon_q,
        grid_bytes,
        icao_bytes,
    )
    raw_body = header + tier1 + alerts_block + tier2 + tier3 + marine_block
    if len(raw_body) > 0xFFFF:
        raise ValueError(f"wx_grid_v2 raw body too large for uint16 header: {len(raw_body)} bytes")
    comp_body = zlib.compress(raw_body, level=9)
    if len(comp_body) > 0xFFFF:
        raise ValueError(f"wx_grid_v2 compressed body too large for uint16 header: {len(comp_body)} bytes")
    crc = zlib.crc32(raw_body) & 0xFFFFFFFF
    wire = (
        _WX2_MAGIC_WRAP
        + struct.pack(">HH", len(raw_body), len(comp_body))
        + comp_body
        + struct.pack(">I", crc)
    )

    wire_len = len(wire)
    tier_bytes: dict[str, int] = {
        "header_obs": len(header) + len(tier1) + len(alerts_block),
        "forecast_48h": len(tier2),
        "synoptic_grid": len(tier3),
    }
    if marine_block:
        tier_bytes["marine"] = len(marine_block)

    return {
        "version": WX_GRID_V2_VERSION,
        "wire_b64": base64.b64encode(wire).decode("ascii"),
        "raw_bytes": len(raw_body),
        "compressed_bytes": len(comp_body),
        "wire_bytes": wire_len,
        "crc32_hex": f"{crc:08X}",
        "tx_time_s_4kbps": round((wire_len * 8.0) / _WX2_TX_BPS_4KBPS, 2),
        "tx_time_s_1200bps": round((wire_len * 8.0) / _WX2_TX_BPS_1200, 2),
        "compression_ratio": round(len(raw_body) / max(1, len(comp_body)), 2),
        "tier_bytes": tier_bytes,
        "grid_dims": grid_dims,
        "flags": flags,
    }


def decode_wx_grid_v2(wire: bytes | str) -> dict[str, Any]:
    """Validate magic + CRC-32 and unpack a `wx_grid_v2` frame into JSON-serializable tiers."""
    if isinstance(wire, str):
        text = wire.strip()
        if text.startswith("data:") and "," in text:
            text = text.split(",", 1)[1]
        try:
            raw = base64.b64decode(text, validate=False)
        except Exception as exc:  # pragma: no cover - defensive
            raise ValueError(f"Invalid base64 wx_grid_v2 payload: {exc}") from exc
    elif isinstance(wire, (bytes, bytearray, memoryview)):
        raw = bytes(wire)
    else:
        raise ValueError("wire must be bytes or a base64-encoded str")

    if len(raw) < 12 or raw[:4] != _WX2_MAGIC_WRAP:
        raise ValueError("Not a wx_grid_v2 frame (bad WX2Z magic or truncated wrapper)")
    len_raw, len_comp = struct.unpack(">HH", raw[4:8])
    if len(raw) < 8 + len_comp + 4:
        raise ValueError("Truncated wx_grid_v2 frame")
    comp_body = raw[8 : 8 + len_comp]
    stored_crc = struct.unpack(">I", raw[8 + len_comp : 12 + len_comp])[0]
    try:
        # An attached WX2 frame declares a 16-bit output size. Decode only
        # that many bytes plus one to detect a mismatched length.
        inflater = zlib.decompressobj()
        body = inflater.decompress(comp_body, len_raw + 1)
        if not inflater.eof or inflater.unused_data or inflater.unconsumed_tail:
            raise ValueError("Incomplete or overlong wx_grid_v2 payload")
    except zlib.error as exc:
        raise ValueError(f"Corrupt wx_grid_v2 zlib payload: {exc}") from exc
    if len(body) != len_raw:
        raise ValueError(f"wx_grid_v2 raw length mismatch: header={len_raw}, actual={len(body)}")
    crc = zlib.crc32(body) & 0xFFFFFFFF
    if crc != stored_crc:
        raise ValueError(
            f"wx_grid_v2 CRC-32 mismatch: expected {stored_crc:08X}, computed {crc:08X}"
        )

    if len(body) < _WX2_HEADER_STRUCT.size or body[:3] != _WX2_MAGIC_HEADER:
        raise ValueError("wx_grid_v2 body missing WX2 header")
    (
        _magic,
        version,
        flags,
        ts,
        lat_q,
        lon_q,
        grid_raw,
        icao_raw,
    ) = _WX2_HEADER_STRUCT.unpack(body[: _WX2_HEADER_STRUCT.size])
    if version != WX_GRID_V2_VERSION:
        raise ValueError(f"Unsupported wx_grid_v2 version: {version}")
    off = _WX2_HEADER_STRUCT.size

    if len(body) < off + _WX2_TIER1_STRUCT.size:
        raise ValueError("Truncated wx_grid_v2 Tier 1 block")
    (
        t_q,
        d_q,
        f_q,
        rh_q,
        baro_q,
        dp3_q,
        wdir_q,
        wkt_q,
        gkt_q,
        pp_q,
        ceil_q,
        vis_q,
        cat_q,
        wx_raw,
        sfi_q,
        sn_q,
        kp_q,
        a_q,
        muf_q,
        band_mask,
    ) = _WX2_TIER1_STRUCT.unpack(body[off : off + _WX2_TIER1_STRUCT.size])
    off += _WX2_TIER1_STRUCT.size

    current = {
        "temp_c": _wx_dec_i16(t_q),
        "dewp_c": _wx_dec_i16(d_q),
        "feels_c": _wx_dec_i16(f_q),
        "rh": None if rh_q == 255 else int(rh_q),
        "baro_hpa": None if baro_q == 0 else round(baro_q / 10.0, 2),
        "baro_trend_3h": _wx_dec_i16(dp3_q),
        "wind_dir_deg": None if wdir_q == _WX2_UNL_U16 else int(wdir_q),
        "wind_kt": None if wkt_q == 255 else round(float(wkt_q), 1),
        "gust_kt": None if gkt_q == 255 else round(float(gkt_q), 1),
        "precip_prob": None if pp_q == 255 else int(pp_q),
        "ceiling_ft": None if ceil_q == _WX2_UNL_U16 else int(ceil_q) * 100,
        "visibility_sm": None if vis_q == _WX2_UNL_U16 else round(vis_q / 10.0, 1),
        "flight_cat": _FLIGHT_CATS[cat_q] if cat_q < len(_FLIGHT_CATS) else "UNK",
        "condition_abbr": _wx_ascii_decode(wx_raw),
    }

    bands = {
        band: _BAND_INT_TO_STATUS.get((band_mask >> (2 * idx)) & 0x03, "UNK")
        for idx, band in enumerate(_BAND_ORDER)
    }
    space_weather = {
        "sfi": None if sfi_q == 0 else round(sfi_q / 10.0, 1),
        "sunspots": None if sn_q == _WX2_UNL_U16 else int(sn_q),
        "kp": None if kp_q == 255 else round(kp_q / 10.0, 1),
        "a_index": None if a_q == _WX2_UNL_U16 else int(a_q),
        "muf_mhz": None if muf_q == 0 else round(muf_q / 10.0, 1),
        "bands": bands,
    }

    alerts: list[dict[str, Any]] = []
    if flags & _WX2_FLAG_HAS_ALERTS:
        if len(body) < off + 1:
            raise ValueError("Truncated wx_grid_v2 alerts count")
        count = body[off]
        off += 1
        if len(body) < off + count * _WX2_ALERT_STRUCT.size:
            raise ValueError("Truncated wx_grid_v2 alert rows")
        for _ in range(count):
            sev_q, ev_raw, exp_q = _WX2_ALERT_STRUCT.unpack(body[off : off + _WX2_ALERT_STRUCT.size])
            off += _WX2_ALERT_STRUCT.size
            alerts.append(
                {
                    "event": _wx_ascii_decode(ev_raw),
                    "severity": _SEVERITY_INT_TO_STR.get(sev_q, "UNKNOWN"),
                    "expires": exp_q or None,
                }
            )

    forecast_48h: list[dict[str, Any]] = []
    if flags & _WX2_FLAG_HAS_F48:
        if len(body) < off + 1:
            raise ValueError("Truncated wx_grid_v2 Tier 2 count")
        count = body[off]
        off += 1
        if len(body) < off + count * _WX2_TIER2_ROW_STRUCT.size:
            raise ValueError("Truncated wx_grid_v2 Tier 2 rows")
        for _ in range(count):
            ft_q, fw_q, fd_q, fp_q, fc_raw, fl_raw = _WX2_TIER2_ROW_STRUCT.unpack(
                body[off : off + _WX2_TIER2_ROW_STRUCT.size]
            )
            off += _WX2_TIER2_ROW_STRUCT.size
            forecast_48h.append(
                {
                    "label": _wx_ascii_decode(fl_raw),
                    "temp_c": _wx_dec_i16(ft_q),
                    "wind_kt": None if fw_q == 255 else round(float(fw_q), 1),
                    "wind_dir_16": None if fd_q == 255 else int(fd_q),
                    "wind_dir_card": None if fd_q == 255 else _COMPASS_16[fd_q % 16],
                    "precip_prob": None if fp_q == 255 else int(fp_q),
                    "condition_abbr": _wx_ascii_decode(fc_raw),
                }
            )

    synoptic: dict[str, Any] | None = None
    if flags & _WX2_FLAG_HAS_SYN:
        if len(body) < off + _WX2_SYN_HEADER_STRUCT.size:
            raise ValueError("Truncated wx_grid_v2 Tier 3 header")
        (
            lat_min_q,
            lat_max_q,
            lon_min_q,
            lon_max_q,
            ny,
            nx,
            min_p_q,
            min_t_q,
        ) = _WX2_SYN_HEADER_STRUCT.unpack(body[off : off + _WX2_SYN_HEADER_STRUCT.size])
        off += _WX2_SYN_HEADER_STRUCT.size
        if ny < 1 or nx < 1 or ny > _WX2_MAX_GRID_LAT or nx > _WX2_MAX_GRID_LON:
            raise ValueError(f"Invalid wx_grid_v2 grid dims: {ny}x{nx}")
        n = ny * nx
        if len(body) < off + n * 4 + 1:
            raise ValueError("Truncated wx_grid_v2 Tier 3 grid arrays")
        p_deltas = body[off : off + n]
        off += n
        t_deltas = body[off : off + n]
        off += n
        u_vals = struct.unpack(f">{n}b", body[off : off + n])
        off += n
        v_vals = struct.unpack(f">{n}b", body[off : off + n])
        off += n
        center_count = body[off]
        off += 1
        if len(body) < off + center_count * _WX2_CENTER_STRUCT.size:
            raise ValueError("Truncated wx_grid_v2 Tier 3 centers")
        centers: list[dict[str, Any]] = []
        for _ in range(center_count):
            ctype_b, clat_q, clon_q, chpa_q = _WX2_CENTER_STRUCT.unpack(
                body[off : off + _WX2_CENTER_STRUCT.size]
            )
            off += _WX2_CENTER_STRUCT.size
            centers.append(
                {
                    "type": ctype_b.decode("ascii", errors="replace"),
                    "lat": round(clat_q / 100.0, 2),
                    "lon": round(clon_q / 100.0, 2),
                    "hpa": round(chpa_q / 10.0, 1),
                }
            )

        lat_min, lat_max = lat_min_q / 100.0, lat_max_q / 100.0
        lon_min, lon_max = lon_min_q / 100.0, lon_max_q / 100.0
        lats = (
            [round(lat_min, 2)]
            if ny == 1
            else [round(lat_min + j * (lat_max - lat_min) / (ny - 1), 4) for j in range(ny)]
        )
        lons = (
            [round(lon_min, 2)]
            if nx == 1
            else [round(lon_min + i * (lon_max - lon_min) / (nx - 1), 4) for i in range(nx)]
        )
        base_p = min_p_q / 10.0
        base_t = min_t_q / 10.0
        pressure_hpa: list[list[float]] = []
        temp_c: list[list[float]] = []
        wind_kt: list[list[float]] = []
        wind_dir_deg: list[list[float]] = []
        for j in range(ny):
            p_row: list[float] = []
            t_row: list[float] = []
            w_row: list[float] = []
            d_row: list[float] = []
            for i in range(nx):
                k = j * nx + i
                p_row.append(round(base_p + p_deltas[k] * 0.25, 2))
                t_row.append(round(base_t + t_deltas[k] * 0.5, 2))
                u = u_vals[k] * 2.0
                v = v_vals[k] * 2.0
                spd = math.hypot(u, v)
                w_row.append(round(spd, 1))
                if spd > 0.05:
                    d_row.append(
                        round((math.degrees(math.atan2(-u, -v)) + 360.0) % 360.0, 0)
                    )
                else:
                    d_row.append(0.0)
            pressure_hpa.append(p_row)
            temp_c.append(t_row)
            wind_kt.append(w_row)
            wind_dir_deg.append(d_row)
        synoptic = {
            "bounds": {
                "lat_min": lat_min,
                "lat_max": lat_max,
                "lon_min": lon_min,
                "lon_max": lon_max,
            },
            "ny": ny,
            "nx": nx,
            "lats": lats,
            "lons": lons,
            "min_p_hpa": base_p,
            "min_t_c": base_t,
            "pressure_hpa": pressure_hpa,
            "temp_c": temp_c,
            "wind_kt": wind_kt,
            "wind_dir_deg": wind_dir_deg,
            "centers": centers,
        }

    marine: dict[str, Any] | None = None
    if flags & _WX2_FLAG_MARINE:
        if len(body) < off + _WX2_MARINE_STRUCT.size:
            raise ValueError("Truncated wx_grid_v2 Marine block")
        wave_q, swell_q, period_q, sdir_q, sst_q = _WX2_MARINE_STRUCT.unpack(
            body[off : off + _WX2_MARINE_STRUCT.size]
        )
        off += _WX2_MARINE_STRUCT.size
        wave_m = None if wave_q == _WX2_UNL_U16 else round(wave_q / 10.0, 1)
        swell_m = None if swell_q == _WX2_UNL_U16 else round(swell_q / 10.0, 1)
        swell_period_s = None if period_q == _WX2_UNL_U16 else round(period_q / 10.0, 1)
        swell_dir_deg = None if sdir_q == _WX2_UNL_U16 else int(sdir_q)
        sst_c = _wx_dec_i16(sst_q)
        marine = {
            "available": True,
            "current": {
                "wave_m": wave_m,
                "wave_ft": round(wave_m * 3.28084, 1) if wave_m is not None else None,
                "swell_m": swell_m,
                "swell_ft": round(swell_m * 3.28084, 1) if swell_m is not None else None,
                "swell_period_s": swell_period_s,
                "swell_dir_deg": swell_dir_deg,
                "swell_dir_card": (
                    _COMPASS_16[int(((swell_dir_deg % 360) + 11.25) // 22.5) % 16]
                    if swell_dir_deg is not None
                    else None
                ),
                "sst_c": sst_c,
                "sst_f": round(sst_c * 9.0 / 5.0 + 32.0, 1) if sst_c is not None else None,
            },
        }

    try:
        ts_iso = datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except Exception:  # pragma: no cover - defensive
        ts_iso = None

    return {
        "version": WX_GRID_V2_VERSION,
        "qth": {
            "lat": round(lat_q / 100.0, 2),
            "lon": round(lon_q / 100.0, 2),
            "grid": _wx_ascii_decode(grid_raw),
            "icao": _wx_ascii_decode(icao_raw),
            "timestamp": ts,
            "timestamp_iso": ts_iso,
        },
        "current": current,
        "space_weather": space_weather,
        "alerts": alerts,
        "forecast_48h": forecast_48h,
        "synoptic": synoptic,
        "marine": marine,
        "flags": flags,
        "crc_ok": True,
        "crc32_hex": f"{crc:08X}",
        "wire_bytes": len(raw),
        "raw_bytes": len(body),
    }


def _export_inputs(weather: dict, space_wx: dict) -> tuple[dict, dict]:
    """Strip expired contributions without mutating the last-known display values."""
    weather, space_wx = dict(weather), dict(space_wx)
    for key, fields in {
        "surface": ("current",), "aviation": ("metar",),
        "forecast": ("grid_48h", "hourly"), "alerts": ("alerts",),
    }.items():
        if weather.get("health", {}).get(key, {}).get("state", "fresh") != "fresh":
            for field in fields:
                weather.pop(field, None)
    for key, fields in {
        "sfi": ("sfi", "propagation"), "kp": ("kp", "a_index", "propagation"),
        "xray": ("xray_class", "propagation"), "wind": ("solar_wind_kms",),
        "mag": ("imf_bz_nt",), "sunspots": ("sunspots",),
    }.items():
        if space_wx.get("health", {}).get(key, {}).get("state", "fresh") != "fresh":
            for field in fields:
                space_wx.pop(field, None)
    return weather, space_wx


def build_wx_bundle(
    weather: dict[str, Any],
    space_wx: dict[str, Any],
    synoptic: dict[str, Any] | None = None,
    marine: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Serialize live telemetry into the compact OpenX6X00/Fireball wire schema + real codec metrics."""
    weather, space_wx = _export_inputs(weather, space_wx)
    loc = weather.get("location") or {}
    cur = weather.get("current") or {}
    metar = weather.get("metar") or {}
    alerts = weather.get("alerts") or []
    grid_48h = weather.get("grid_48h") or []
    prop = (space_wx.get("propagation") or {})

    bundle: dict[str, Any] = {
        "v": 1,
        "ts": weather.get("fetched_at"),
        "qth": {
            "name": loc.get("name"),
            "grid": loc.get("grid"),
            "icao": metar.get("icao") or loc.get("icao"),
            "lat": loc.get("lat"),
            "lon": loc.get("lon"),
        },
        "cur": {
            "tc": cur.get("temp_c"),
            "dc": cur.get("dewp_c"),
            "fc": cur.get("feels_c"),
            "rh": cur.get("humidity"),
            "hpa": cur.get("baro_hpa"),
            "dp3": cur.get("baro_trend_3h"),
            "wdir": cur.get("wind_dir_card"),
            "wkt": cur.get("wind_kt"),
            "gkt": cur.get("gust_kt"),
            "pp": cur.get("precip_prob"),
            "ceil": cur.get("ceiling_ft"),
            "vis": cur.get("visibility_sm"),
            "cat": cur.get("flight_cat"),
            "wx": cur.get("condition_abbr"),
        },
        "f48": [
            [
                r["label"],
                r["temp_c"],
                r["wind_dir_card"],
                r["wind_kt"],
                r["precip_prob"],
                r["condition_abbr"],
            ]
            for r in grid_48h
        ],
        "swx": {
            "sfi": space_wx.get("sfi"),
            "sn": space_wx.get("sunspots"),
            "kp": space_wx.get("kp"),
            "a": space_wx.get("a_index"),
            "xr": space_wx.get("xray_class"),
            "muf": prop.get("muf_mhz"),
            "b": {b["band"]: b["now"] for b in (prop.get("bands") or []) if b["band"] in ("80m", "40m", "30m", "20m", "15m", "10m")},
        },
        "alrt": [
            {"ev": a.get("event"), "sev": a.get("severity"), "exp": a.get("expires")}
            for a in alerts[:4]
        ],
    }

    if synoptic and synoptic.get("grid_state", "fresh") == "fresh":
        bundle["syn"] = {
            "hl": [[c["type"], c["lat"], c["lon"], c["hpa"]] for c in (synoptic.get("centers") or [])[:4]],
            "pr": [
                (synoptic.get("pressure_range") or {}).get("min_hpa"),
                (synoptic.get("pressure_range") or {}).get("max_hpa"),
            ],
        }

    compact_json = json.dumps(bundle, separators=(",", ":")).encode("utf-8")
    # Rich human-readable equivalent (for comparing effective data volume like screenshot #1)
    pretty_bytes = len(json.dumps(bundle, indent=2).encode("utf-8")) + len((metar.get("raw_metar") or "").encode()) + len((metar.get("raw_taf") or "").encode())
    z_bytes = len(zlib.compress(compact_json, level=9))
    # Fireball L4 RWKV-INT8 + JSON Task Vector measured ratio on compact NDJSON/JSON = ~9.2x-10.25x vs pretty / ~3.6x vs compact
    est_l4_bytes = max(96, int(round(len(compact_json) / 3.45)))
    eff_ratio = round(pretty_bytes / max(1, est_l4_bytes), 1)
    # Air-time estimate at the legacy 4.07 kbps comparison rate
    tx_time_s = round((est_l4_bytes * 8.0) / 4070.0, 2)

    v2_binary: dict[str, Any] | None = None
    try:
        if (weather.get("health") or {}).get("surface", {}).get("state", "fresh") == "fresh":
            grid = synoptic if (synoptic or {}).get("grid_state", "fresh") == "fresh" else None
            v2_binary = encode_wx_grid_v2(weather, space_wx, grid, marine=marine)
    except Exception:
        v2_binary = None

    return {
        "bundle": bundle,
        "metrics": {
            "pretty_bytes": pretty_bytes,
            "compact_json_bytes": len(compact_json),
            "zlib_bytes": z_bytes,
            "fireball_l4_est_bytes": est_l4_bytes,
            "effective_ratio": eff_ratio,
            "zlib_ratio": round(pretty_bytes / max(1, z_bytes), 1),
            "hf_tx_time_s_4kbps": tx_time_s,
            "codec_label": "L4-RWKV INT8 (Est)",
        },
        "v2_binary": v2_binary,
    }


def generate_wx_bulletins(weather: dict[str, Any], space_wx: dict[str, Any]) -> list[dict[str, Any]]:
    """Build real weather bulletins for the Comms Terminal Winlink/Mailbox folder."""
    weather, space_wx = _export_inputs(weather, space_wx)
    loc = weather.get("location") or {}
    cur = weather.get("current") or {}
    metar = weather.get("metar") or {}
    alerts = weather.get("alerts") or []
    prop = space_wx.get("propagation") or {}

    bulletins: list[dict[str, Any]] = []
    def fmt(value: Any, suffix: str = "") -> str:
        return f"{value}{suffix}" if value is not None else "—"

    health = weather.get("health", {})
    surface = health.get("surface", {})
    if surface.get("state", "fresh") == "fresh" and any(
        cur.get(k) is not None for k in ("temp_c", "baro_hpa", "wind_kt", "visibility_sm")
    ):
        lines = [
            f"STATION: {loc.get('name', 'QTH')} [{loc.get('grid', '—')}]",
            f"TEMP/DP: {fmt(cur.get('temp_c'), 'C')} / {fmt(cur.get('dewp_c'), 'C')}",
            f"BARO:    {fmt(cur.get('baro_hpa'), ' hPa')} ({fmt(cur.get('baro_trend_3h'))} /3h)",
            f"WIND:    {cur.get('wind_dir_card') or '—'} {fmt(cur.get('wind_kt'), ' kt')}"
            + (f" G{cur['gust_kt']} kt" if cur.get("gust_kt") is not None else ""),
            f"SKY/VIS: {cur.get('condition') or 'Unknown'} | {cur.get('cloud_cover_str') or '—'}"
            f" | VIS {fmt(cur.get('visibility_sm'), ' sm')} [{cur.get('flight_cat') or 'UNK'}]",
        ]
        for field, name in (("raw_metar", "METAR"), ("raw_taf", "TAF")):
            if metar.get(field):
                lines.append(f"RAW {name}:\n{metar[field]}")
        bulletins.append({"id": "wx-obs-now", "title": f"SURFACE OBS — {loc.get('name', 'QTH')}",
                          "timestamp": weather.get("fetched_at"), "from": surface.get("origin", "HF-RX"),
                          "body": "\n".join(lines)})
    if prop.get("bands") and space_wx.get("sfi") is not None and space_wx.get("kp") is not None:
        lines = [
            f"SOLAR FLUX: {space_wx['sfi']}  SUNSPOTS: {fmt(space_wx.get('sunspots'))}",
            f"Kp: {space_wx['kp']}  A-INDEX: {fmt(space_wx.get('a_index'))}  X-RAY: {space_wx.get('xray_class') or '—'}",
            f"SOLAR WIND: {fmt(space_wx.get('solar_wind_kms'), ' km/s')}  IMF Bz: {fmt(space_wx.get('imf_bz_nt'), ' nT')}",
            f"EST MUF(3000): {fmt(prop.get('muf_mhz'), ' MHz')}",
            "BANDS: " + " | ".join(f"{b['band']}:{b['now']}" for b in prop["bands"]),
        ]
        bulletins.append({"id": "swx-hf-prop", "title": f"HF PROPAGATION — SFI {space_wx['sfi']} / Kp {space_wx['kp']}",
                          "timestamp": space_wx.get("fetched_at"), "from": "NOAA-SWPC", "body": "\n".join(lines)})
    if health.get("alerts", {}).get("state") == "stale":
        return bulletins
    for idx, a in enumerate(alerts[:3]):
        bulletins.append(
            {
                "id": f"nws-alert-{idx}",
                "title": f"ALERT: {a.get('event')}",
                "timestamp": a.get("onset") or weather.get("fetched_at"),
                "from": a.get("sender") or "NWS",
                "body": f"{a.get('headline', '')}\n\n{a.get('description', '')}\n\n{a.get('instruction', '')}".strip(),
            }
        )

    return bulletins
