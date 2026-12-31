"""Persistent off-grid HF received weather store & full DashboardPayload reconstructor."""
from __future__ import annotations

import base64
import json
import math
import os
import re
import struct
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from . import synoptic as synoptic_mod
from .maidenhead import grayline_terminator, latlon_to_maidenhead, solar_elevation_deg
from .weather import WMO_CODES, _METAR_SKY_MAP, c_to_f, compass_dir, hpa_to_inhg
from .wx_bundle import (
    _WX2_TX_BPS_1200,
    _WX2_TX_BPS_4KBPS,
    WX_GRID_V2_VERSION,
    decode_wx_grid_v2,
    generate_wx_bulletins,
)

HF_RX_STORE_PATH = Path.home() / ".hf-signal-lab" / "hf_rx_store.json"
MAX_RX_PACKETS = 32
_STORE_LOCK = threading.RLock()

_BAND_FREQS_MHZ: dict[str, float] = {
    "160m": 1.85,
    "80m": 3.60,
    "60m": 5.35,
    "40m": 7.10,
    "30m": 10.12,
    "20m": 14.10,
    "17m": 18.10,
    "15m": 21.10,
    "12m": 24.92,
    "10m": 28.40,
}

_BAND_TONE: dict[str, str] = {
    "OPEN": "ok",
    "GOOD": "ok",
    "FAIR": "warn",
    "POOR": "err",
    "UNK": "warn",
}

_COND_ABBR_MAP: dict[str, tuple[str, int]] = {}
for _wcode, (_label, _abbr) in WMO_CODES.items():
    _COND_ABBR_MAP[_abbr.upper()] = (_label, _wcode)
for _cover, (_label, _abbr) in _METAR_SKY_MAP.items():
    _COND_ABBR_MAP.setdefault(_abbr.upper(), (_label, 0 if _abbr in ("CLR", "FEW") else 2 if _abbr == "SCT" else 3))
_COND_ABBR_MAP.update(
    {
        "P/CL": ("Partly Cloudy", 2),
        "PTCL": ("Partly Cloudy", 2),
        "CLDY": ("Cloudy", 3),
        "M/CL": ("Mostly Cloudy", 3),
        "SUN": ("Clear Sky", 0),
        "FAIR": ("Mainly Clear", 1),
        "BR": ("Mist", 45),
        "HZ": ("Haze", 45),
        "FU": ("Smoke", 45),
        "RAIN": ("Rain", 63),
        "SNOW": ("Snow", 73),
    }
)

_CLOUD_COVER_PCT: dict[str, int] = {
    "CLR": 0,
    "SKC": 0,
    "CAVOK": 0,
    "SUN": 0,
    "FEW": 20,
    "FAIR": 20,
    "SCT": 45,
    "P/CL": 45,
    "PTCL": 45,
    "BKN": 75,
    "M/CL": 75,
    "OVC": 100,
    "OVX": 100,
    "CLDY": 95,
    "VV": 100,
}

_OFFSET_RE = re.compile(r"^\+?\s*(\d{1,3})\s*h?$", re.IGNORECASE)


def _condition_from_abbr(abbr: str | None) -> tuple[str, int]:
    key = (abbr or "").strip().upper()
    if not key:
        return ("Unknown", 0)
    if key in _COND_ABBR_MAP:
        return _COND_ABBR_MAP[key]
    if "TS" in key:
        return ("Thunderstorm", 95)
    if "FZRA" in key:
        return ("Freezing Rain", 66)
    if "SN" in key:
        return ("Snow", 73)
    if "SHRA" in key:
        return ("Rain Showers", 81)
    if "RA" in key:
        return ("Rain", 63)
    if "DZ" in key:
        return ("Drizzle", 53)
    if "FG" in key:
        return ("Fog", 45)
    return (key, 0)


def _cloud_cover_from_abbr(abbr: str | None) -> int:
    key = (abbr or "").strip().upper()
    if key in _CLOUD_COVER_PCT:
        return _CLOUD_COVER_PCT[key]
    if any(tok in key for tok in ("RA", "SN", "DZ", "FG", "TS", "SH")):
        return 85
    return 50


def _parse_iso_utc(raw: str | None, fallback_ts: int | None = None) -> datetime:
    if isinstance(raw, str) and raw.strip():
        s = raw.strip()
        if s.endswith(("Z", "z")):
            s = s[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(s)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc)
        except ValueError:
            pass
    if isinstance(fallback_ts, (int, float)) and fallback_ts > 0:
        try:
            return datetime.fromtimestamp(int(fallback_ts), tz=timezone.utc)
        except (OSError, OverflowError, ValueError):
            pass
    return datetime.now(timezone.utc)


def _forecast_slots(rows: list[dict[str, Any]]) -> list[tuple[int, dict[str, Any]]]:
    """Normalize display slots without changing the decoded frame or inventing times."""
    by_hour: dict[int, dict[str, Any]] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        match = _OFFSET_RE.fullmatch(str(row.get("label") or "").strip())
        if not match:
            continue
        hour = int(match.group(1))
        # The current observation anchors hour zero. A label alone is not data.
        if not 1 <= hour <= 48:
            continue
        has_reading = any(row.get(key) is not None for key in ("temp_c", "wind_kt", "precip_prob"))
        if not has_reading and not str(row.get("condition_abbr") or "").strip():
            continue
        by_hour[hour] = row  # Last usable duplicate wins in both grid and chart.
    return sorted(by_hour.items())


def _load_packets_unlocked() -> list[dict[str, Any]]:
    path = HF_RX_STORE_PATH
    if not path.exists():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return []
    if isinstance(raw, list):
        return [p for p in raw if isinstance(p, dict)][:MAX_RX_PACKETS]
    if isinstance(raw, dict) and isinstance(raw.get("packets"), list):
        return [p for p in raw["packets"] if isinstance(p, dict)][:MAX_RX_PACKETS]
    return []


def _save_packets_unlocked(packets: list[dict[str, Any]]) -> None:
    path = HF_RX_STORE_PATH
    store_dir = path.parent
    store_dir.mkdir(parents=True, exist_ok=True)
    trimmed = packets[:MAX_RX_PACKETS]
    payload = json.dumps({"version": 1, "packets": trimmed}, indent=2)
    fd, tmp_path = tempfile.mkstemp(
        dir=str(store_dir),
        prefix=".hf_rx_store.",
        suffix=".tmp",
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            tmp_file.write(payload)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        for attempt in range(3):
            try:
                os.replace(tmp_path, path)
                tmp_path = ""
                break
            except PermissionError:
                if attempt == 2:
                    raise
                time.sleep(0.01 * (attempt + 1))
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _build_summary(decoded: dict[str, Any]) -> dict[str, Any]:
    qth = decoded.get("qth") or {}
    cur = decoded.get("current") or {}
    swx = decoded.get("space_weather") or {}
    syn = decoded.get("synoptic")
    mar = decoded.get("marine")
    temp_c = cur.get("temp_c")
    wdir_deg = cur.get("wind_dir_deg")
    cond_abbr = cur.get("condition_abbr") or ""
    cond_label, _ = _condition_from_abbr(cond_abbr)
    grid_dims = [int(syn["ny"]), int(syn["nx"])] if isinstance(syn, dict) else [0, 0]
    return {
        "temp_c": temp_c,
        "temp_f": c_to_f(temp_c) if isinstance(temp_c, (int, float)) else None,
        "baro_hpa": cur.get("baro_hpa"),
        "wind_kt": cur.get("wind_kt"),
        "wind_dir_deg": wdir_deg,
        "wind_dir_card": compass_dir(wdir_deg) if isinstance(wdir_deg, (int, float)) else "VRB",
        "condition_abbr": cond_abbr,
        "condition": cond_label,
        "grid": qth.get("grid") or "",
        "grid_dims": grid_dims,
        "has_marine": bool(isinstance(mar, dict) and mar.get("available")),
        "has_synoptic": isinstance(syn, dict),
        "has_f48": bool(decoded.get("forecast_48h")),
        "alert_count": len(decoded.get("alerts") or []),
        "sfi": swx.get("sfi"),
        "kp": swx.get("kp"),
        "muf_mhz": swx.get("muf_mhz"),
    }


def ingest_wx_packet(
    wire_b64: str,
    from_callsign: str = "HF-PEER",
    freq_hz: int = 7074000,
    mode: str = "FIREBALL MCS 6",
    snr_db: float = 11.5,
    station_name: str | None = None,
) -> dict[str, Any]:
    """CRC-verify, decode, deduplicate, and persist a received `wx_grid_v2` HF packet."""
    clean_b64 = wire_b64.strip() if isinstance(wire_b64, str) else ""
    decoded = decode_wx_grid_v2(clean_b64)

    callsign = (from_callsign or "HF-PEER").strip().upper() or "HF-PEER"
    qth = decoded.get("qth") or {}
    grid = str(qth.get("grid") or "")
    name = (station_name or "").strip() or (f"{callsign} ({grid})" if grid else callsign)
    crc32_hex = str(decoded["crc32_hex"]).upper()
    now_iso = datetime.now(timezone.utc).isoformat()
    summary = _build_summary(decoded)

    with _STORE_LOCK:
        packets = _load_packets_unlocked()
        existing_idx = next(
            (
                idx
                for idx, p in enumerate(packets)
                if str(p.get("from_callsign") or "").upper() == callsign
                and str(p.get("crc32_hex") or "").upper() == crc32_hex
            ),
            None,
        )
        if existing_idx is not None:
            existing = packets.pop(existing_idx)
            packet_id = str(existing.get("id") or f"rx_{int(time.time())}_{crc32_hex[:4].lower()}")
        else:
            base_id = f"rx_{int(time.time())}_{crc32_hex[:4].lower()}"
            used_ids = {str(p.get("id") or "") for p in packets}
            packet_id = base_id
            suffix = 2
            while packet_id in used_ids:
                packet_id = f"{base_id}_{suffix}"
                suffix += 1

        packet: dict[str, Any] = {
            "id": packet_id,
            "from_callsign": callsign,
            "station_name": name,
            "received_at": now_iso,
            "freq_hz": int(freq_hz),
            "mode": str(mode),
            "snr_db": round(float(snr_db), 1),
            "wire_b64": clean_b64,
            "wire_bytes": int(decoded["wire_bytes"]),
            "raw_bytes": int(decoded["raw_bytes"]),
            "crc32_hex": crc32_hex,
            "qth": dict(qth),
            "summary": summary,
        }
        packets.insert(0, packet)
        _save_packets_unlocked(packets)

    return {"packet": packet, "decoded": decoded}


def list_rx_packets() -> list[dict[str, Any]]:
    """Return stored HF received packets ordered newest first."""
    with _STORE_LOCK:
        return _load_packets_unlocked()


def get_rx_packet(packet_id: str) -> dict[str, Any] | None:
    """Return a single stored HF received packet by id, or None."""
    with _STORE_LOCK:
        for pkt in _load_packets_unlocked():
            if pkt.get("id") == packet_id:
                return pkt
    return None


def delete_rx_packet(packet_id: str) -> bool:
    """Delete a stored HF received packet by id; returns True if removed."""
    with _STORE_LOCK:
        packets = _load_packets_unlocked()
        remaining = [p for p in packets if p.get("id") != packet_id]
        if len(remaining) == len(packets):
            return False
        _save_packets_unlocked(remaining)
        return True


def clear_rx_packets() -> int:
    """Remove all stored HF received packets; returns the number deleted."""
    with _STORE_LOCK:
        packets = _load_packets_unlocked()
        count = len(packets)
        _save_packets_unlocked([])
        return count


def get_rx_map_pins() -> list[dict[str, Any]]:
    """Return compact HF-RX station pins for plotting received peers on SynopticMap."""
    pins: list[dict[str, Any]] = []
    for pkt in list_rx_packets():
        qth = pkt.get("qth") or {}
        summary = pkt.get("summary") or {}
        lat = qth.get("lat")
        lon = qth.get("lon")
        if lat is None or lon is None:
            continue
        pins.append(
            {
                "packet_id": pkt.get("id"),
                "callsign": pkt.get("from_callsign"),
                "name": pkt.get("station_name") or pkt.get("from_callsign"),
                "grid": summary.get("grid") or qth.get("grid") or "",
                "lat": float(lat),
                "lon": float(lon),
                "temp_c": summary.get("temp_c"),
                "temp_f": summary.get("temp_f"),
                "wind_kt": summary.get("wind_kt"),
                "wind_dir_deg": summary.get("wind_dir_deg"),
                "wind_dir_card": summary.get("wind_dir_card") or "VRB",
                "baro_hpa": summary.get("baro_hpa"),
                "condition": summary.get("condition") or summary.get("condition_abbr") or "",
                "received_at": pkt.get("received_at"),
                "crc32_hex": pkt.get("crc32_hex"),
            }
        )
    return pins


def _lerp_opt(a: float | None, b: float | None, t: float) -> float | None:
    if a is None and b is None:
        return None
    if a is None:
        return b
    if b is None:
        return a
    return a + (b - a) * t


def _lerp_angle_deg(a: float | None, b: float | None, t: float) -> float | None:
    if a is None and b is None:
        return None
    if a is None:
        return round(b % 360.0, 0)  # type: ignore[operator]
    if b is None:
        return round(a % 360.0, 0)
    delta = ((b - a + 540.0) % 360.0) - 180.0
    return round((a + delta * t) % 360.0, 0)


def _card_to_deg(card: str | None) -> float | None:
    if not card:
        return None
    dirs = (
        "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
        "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
    )
    up = card.strip().upper()
    if up in dirs:
        return dirs.index(up) * 22.5
    return None


def _reconstruct_hourly_and_grid48(
    cur: dict[str, Any],
    f48_raw: list[dict[str, Any]],
    base_dt: datetime,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Interpolate only through the last received future slot, inclusive."""
    slots = _forecast_slots(f48_raw)
    if not slots:
        return [], []

    base_temp = cur.get("temp_c")
    base_dewp = cur.get("dewp_c")
    base_rh = cur.get("rh")
    base_baro = cur.get("baro_hpa")
    base_wind = cur.get("wind_kt") if cur.get("wind_kt") is not None else 0.0
    base_gust = cur.get("gust_kt")
    base_wdir = cur.get("wind_dir_deg")
    base_pop = int(cur.get("precip_prob") or 0)
    base_vis = cur.get("visibility_sm")
    base_abbr = str(cur.get("condition_abbr") or "CLR")

    anchors_by_h: dict[int, dict[str, Any]] = {
        0: {
            "offset_h": 0,
            "temp_c": float(base_temp) if isinstance(base_temp, (int, float)) else None,
            "wind_kt": float(base_wind) if isinstance(base_wind, (int, float)) else 0.0,
            "wind_dir_deg": float(base_wdir) if isinstance(base_wdir, (int, float)) else None,
            "precip_prob": float(base_pop),
            "condition_abbr": base_abbr,
        }
    }

    grid_48h: list[dict[str, Any]] = []
    for off_h, slot in slots:
        slot_temp = slot.get("temp_c")
        slot_wind = slot.get("wind_kt")
        slot_dir_16 = slot.get("wind_dir_16")
        slot_card = slot.get("wind_dir_card")
        if isinstance(slot_dir_16, (int, float)):
            slot_deg: float | None = float(slot_dir_16) * 22.5
        else:
            slot_deg = _card_to_deg(slot_card)
        slot_pop = slot.get("precip_prob")
        slot_abbr = str(slot.get("condition_abbr") or base_abbr)
        slot_cond, _ = _condition_from_abbr(slot_abbr)
        slot_dt = base_dt + timedelta(hours=off_h)
        wkt_val = float(slot_wind) if isinstance(slot_wind, (int, float)) else None

        anchors_by_h[off_h] = {
            "offset_h": off_h,
            "temp_c": float(slot_temp) if isinstance(slot_temp, (int, float)) else None,
            "wind_kt": wkt_val,
            "wind_dir_deg": slot_deg,
            "precip_prob": float(slot_pop) if isinstance(slot_pop, (int, float)) else None,
            "condition_abbr": slot_abbr,
        }

        grid_48h.append(
            {
                "label": f"+{off_h:02d}h",
                "time": slot_dt.strftime("%Y-%m-%dT%H:%M"),
                "temp_f": c_to_f(slot_temp) if isinstance(slot_temp, (int, float)) else None,
                "temp_c": round(float(slot_temp), 1) if isinstance(slot_temp, (int, float)) else None,
                "wind_dir_card": slot_card or (compass_dir(slot_deg) if slot_deg is not None else "VRB"),
                "wind_kt": round(wkt_val, 1) if wkt_val is not None else None,
                "wind_kmh": round(wkt_val * 1.852, 1) if wkt_val is not None else None,
                "precip_prob": int(round(float(slot_pop))) if isinstance(slot_pop, (int, float)) else 0,
                "condition_abbr": slot_abbr,
                "condition": slot_cond,
            }
        )

    anchors = [anchors_by_h[h] for h in sorted(anchors_by_h)]
    hourly: list[dict[str, Any]] = []
    for h in range(slots[-1][0] + 1):
        if h <= anchors[0]["offset_h"]:
            a0 = a1 = anchors[0]
            frac = 0.0
        elif h >= anchors[-1]["offset_h"]:
            a0 = a1 = anchors[-1]
            frac = 0.0
        else:
            a0 = anchors[0]
            a1 = anchors[-1]
            for k in range(len(anchors) - 1):
                if anchors[k]["offset_h"] <= h <= anchors[k + 1]["offset_h"]:
                    a0, a1 = anchors[k], anchors[k + 1]
                    break
            span = max(1, a1["offset_h"] - a0["offset_h"])
            frac = (h - a0["offset_h"]) / span

        tc_raw = _lerp_opt(a0["temp_c"], a1["temp_c"], frac)
        tc = round(tc_raw, 1) if tc_raw is not None else None
        wk_raw = _lerp_opt(a0["wind_kt"], a1["wind_kt"], frac)
        wk = round(max(0.0, wk_raw), 1) if wk_raw is not None else 0.0
        wd = _lerp_angle_deg(a0["wind_dir_deg"], a1["wind_dir_deg"], frac)
        pop_raw = _lerp_opt(a0["precip_prob"], a1["precip_prob"], frac)
        pop = int(round(max(0.0, min(100.0, pop_raw or 0.0))))
        cond_abbr = a0["condition_abbr"] if frac < 0.5 else a1["condition_abbr"]
        cond_label, wcode = _condition_from_abbr(cond_abbr)
        step_dt = base_dt + timedelta(hours=h)

        # Keep dewpoint / gust grounded at t=0 without inventing unobserved swings
        dewp_c = round(float(base_dewp), 1) if isinstance(base_dewp, (int, float)) else None
        gust_kt = round(float(base_gust), 1) if (h == 0 and isinstance(base_gust, (int, float))) else None

        hourly.append(
            {
                "offset_h": h,
                "time": step_dt.strftime("%Y-%m-%dT%H:%M"),
                "temp_c": tc,
                "temp_f": c_to_f(tc),
                "dewp_c": dewp_c,
                "dewp_f": c_to_f(dewp_c),
                "humidity": base_rh,
                "precip_prob": pop,
                "precip_mm": 0.0,
                "snowfall_cm": 0.0,
                "pressure_hpa": round(float(base_baro), 1) if isinstance(base_baro, (int, float)) else None,
                "cloud_cover": _cloud_cover_from_abbr(cond_abbr),
                "visibility_sm": base_vis,
                "wind_kmh": round(wk * 1.852, 1),
                "wind_kt": wk,
                "gust_kmh": round(gust_kt * 1.852, 1) if gust_kt is not None else None,
                "gust_kt": gust_kt,
                "wind_dir_deg": wd,
                "wind_dir_card": compass_dir(wd) if wd is not None else "VRB",
                "uv_index": 0.0,
                "weather_code": wcode,
                "condition": cond_label,
                "condition_abbr": cond_abbr,
            }
        )

    return hourly, grid_48h


def _reconstruct_synoptic(
    decoded_syn: dict[str, Any],
    *,
    center_lat: float,
    center_lon: float,
    from_callsign: str,
    fetched_at: str,
) -> dict[str, Any]:
    """Contour decoded Tier 3 grid using synoptic.py's exact marching-squares pipeline."""
    lats: list[float] = list(decoded_syn["lats"])
    lons: list[float] = list(decoded_syn["lons"])
    ny = int(decoded_syn["ny"])
    nx = int(decoded_syn["nx"])
    p_grid: list[list[float]] = decoded_syn["pressure_hpa"]
    t_grid: list[list[float]] = decoded_syn["temp_c"]
    w_grid: list[list[float]] = decoded_syn["wind_kt"]
    d_grid: list[list[float]] = decoded_syn["wind_dir_deg"]
    bounds = decoded_syn["bounds"]

    flat_p = [p_grid[j][i] for j in range(ny) for i in range(nx)]
    p_min = min(flat_p)
    p_max = max(flat_p)
    lat_span = abs(lats[-1] - lats[0]) if ny > 1 else 0.0
    lon_span = abs(lons[-1] - lons[0]) if nx > 1 else 0.0
    step_hpa = 4 if (max(lat_span, lon_span) > 16.0 or (p_max - p_min) > 20.0) else 2

    # Upsample 3x with synoptic's bilinear upsampler before marching squares
    up_lats, up_lons, up_pressure = synoptic_mod._upsample_grid_bilinear(
        lats, lons, p_grid, factor=3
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
        segs = synoptic_mod._marching_squares_segments(up_lats, up_lons, up_pressure, float(level))
        lines = synoptic_mod._stitch_segments(
            segs, eps=stitch_eps, decimals=decimals, min_length=min_poly_len
        )
        if lines:
            isobars.append({"hpa": level, "lines": lines})

    # Convert wind speed/dir back to meteorological (u, v) for baroclinic front detection
    u_grid: list[list[float]] = [[0.0] * nx for _ in range(ny)]
    v_grid: list[list[float]] = [[0.0] * nx for _ in range(ny)]
    wind_barbs: list[dict[str, Any]] = []
    for j in range(ny):
        for i in range(nx):
            spd = float(w_grid[j][i])
            wdir = float(d_grid[j][i])
            rad = math.radians(wdir)
            u_grid[j][i] = -spd * math.sin(rad)
            v_grid[j][i] = -spd * math.cos(rad)
            t_val = float(t_grid[j][i])
            wind_barbs.append(
                {
                    "lat": round(lats[j], 3),
                    "lon": round(((lons[i] + 180.0) % 360.0) - 180.0, 3),
                    "speed_kt": round(spd, 1),
                    "dir_deg": round(wdir, 0),
                    "pressure_hpa": round(float(p_grid[j][i]), 1),
                    "temp_c": round(t_val, 1),
                    "temp_f": c_to_f(t_val),
                }
            )

    decoded_centers = [dict(c) for c in (decoded_syn.get("centers") or []) if isinstance(c, dict)]
    if decoded_centers:
        centers = decoded_centers
    elif ny >= 3 and nx >= 3:
        min_prominence = 0.35 if step_hpa >= 4 else 0.25
        centers = synoptic_mod._find_pressure_centers(lats, lons, p_grid, min_prominence=min_prominence)
    else:
        centers = []

    fronts = synoptic_mod._derive_baroclinic_fronts(lats, lons, t_grid, u_grid, v_grid, centers)

    return {
        "fetched_at": fetched_at,
        "center": {"lat": round(center_lat, 4), "lon": round(center_lon, 4)},
        "bounds": {
            "lat_min": round(float(bounds["lat_min"]), 4),
            "lat_max": round(float(bounds["lat_max"]), 4),
            "lon_min": round(float(bounds["lon_min"]), 4),
            "lon_max": round(float(bounds["lon_max"]), 4),
        },
        "data_source": f"HF-RX {from_callsign} (wx_grid_v2)",
        "model_tier": "HF-RX",
        "grid_resolution": f"{ny}x{nx} (HF-RX)",
        "grid_points": ny * nx,
        "isobar_step_hpa": step_hpa,
        "pressure_range": {"min_hpa": round(p_min, 1), "max_hpa": round(p_max, 1)},
        "isobars": isobars,
        "centers": centers,
        "fronts": fronts,
        "wind_barbs": wind_barbs,
        "metar_pins": [],
        "rainviewer": {"host": "", "radar": [], "satellite": []},
        "grayline": grayline_terminator(),
    }


def _kp_to_g_scale(kp: float) -> tuple[str, str]:
    if kp >= 9.0:
        return ("G5", "extreme")
    if kp >= 8.0:
        return ("G4", "severe")
    if kp >= 7.0:
        return ("G3", "strong")
    if kp >= 6.0:
        return ("G2", "moderate")
    if kp >= 5.0:
        return ("G1", "minor")
    return ("G0", "none")


def _reconstruct_space_weather(
    swx_dec: dict[str, Any],
    *,
    lat: float,
    lon: float,
    base_dt: datetime,
    fetched_at: str,
) -> dict[str, Any]:
    sfi_val = swx_dec.get("sfi")
    sunspots = swx_dec.get("sunspots")
    kp_val = swx_dec.get("kp")
    a_val = swx_dec.get("a_index")
    muf_dec = swx_dec.get("muf_mhz")
    raw_bands = swx_dec.get("bands") if isinstance(swx_dec.get("bands"), dict) else {}

    sfi_f = float(sfi_val) if isinstance(sfi_val, (int, float)) else 0.0
    kp_f = float(kp_val) if isinstance(kp_val, (int, float)) else 0.0
    sfi_model = sfi_f if sfi_f > 0 else 100.0
    a_index = int(a_val) if isinstance(a_val, (int, float)) else 0

    g_code, g_text = _kp_to_g_scale(kp_f)
    scales = {
        "R": "R0",
        "S": "S0",
        "G": g_code,
        "R_text": "none",
        "S_text": "none",
        "G_text": g_text,
    }

    el_now = solar_elevation_deg(lat, lon, base_dt)
    is_day = el_now > -4.0
    is_grayline = -8.0 <= el_now <= 8.0

    # Reuse space_weather._estimate_fof2_muf & propagation helpers when importable
    muf_24h: list[dict[str, Any]] = []
    prop_base: dict[str, Any] | None = None
    storm_alerts: list[dict[str, str]] = []
    vhf_status: dict[str, str] | None = None
    fof2_now = 0.0
    muf_calc = 0.0
    try:
        from . import space_weather as sw_mod

        fof2_raw, muf_calc = sw_mod._estimate_fof2_muf(sfi=sfi_model, kp=kp_f, el_deg=el_now)
        fof2_now = round(fof2_raw, 1)
        for offset_h in range(24):
            dt_step = base_dt + timedelta(hours=offset_h)
            el_step = solar_elevation_deg(lat, lon, dt_step)
            fof2_s, muf_s = sw_mod._estimate_fof2_muf(sfi=sfi_model, kp=kp_f, el_deg=el_step)
            muf_24h.append(
                {
                    "offset_h": offset_h,
                    "utc_hour": dt_step.hour,
                    "solar_el_deg": round(el_step, 1),
                    "fof2_mhz": round(fof2_s, 1),
                    "muf_mhz": muf_s,
                }
            )
        prop_base = sw_mod._compute_hf_propagation(
            sfi=sfi_model, kp=kp_f, xray_flux=1.0e-6, lat=lat, lon=lon
        )
        storm_alerts = sw_mod._build_storm_alerts(
            kp=kp_f,
            a_index=a_index,
            bz_nt=None,
            xray_flux=None,
            xray_class="—",
            wind_kms=None,
            scales=scales,
        )
        vhf_status = sw_mod._compute_vhf_status(
            kp=kp_f, bz_nt=None, sfi=sfi_model, lat=lat, now=base_dt
        )
    except Exception:
        prop_base = None

    muf_mhz = float(muf_dec) if isinstance(muf_dec, (int, float)) else muf_calc
    if fof2_now <= 0.0 and muf_mhz > 0.0:
        fof2_now = round(muf_mhz / 2.95, 1)

    bands_out: list[dict[str, Any]] = []
    if prop_base and isinstance(prop_base.get("bands"), list):
        for b in prop_base["bands"]:
            name = b["band"]
            dec_status = str(raw_bands.get(name) or "").strip().upper()
            if dec_status and dec_status != "UNK":
                tone = _BAND_TONE.get(dec_status, b["tone"])
                bands_out.append({**b, "now": dec_status, "tone": tone})
            else:
                bands_out.append(dict(b))
    else:
        for name, mhz in _BAND_FREQS_MHZ.items():
            status = str(raw_bands.get(name) or "UNK").strip().upper()
            tone = _BAND_TONE.get(status, "warn")
            bands_out.append(
                {
                    "band": name,
                    "freq_mhz": mhz,
                    "now": status,
                    "tone": tone,
                    "day": status,
                    "day_tone": tone,
                    "night": status,
                    "night_tone": tone,
                }
            )

    kp_history = [{"time": fetched_at, "kp": round(kp_f, 2), "a": a_index}] if kp_val is not None else []

    out: dict[str, Any] = {
        "fetched_at": fetched_at,
        "sfi": round(sfi_f, 1),
        "sunspots": int(sunspots) if isinstance(sunspots, (int, float)) else 0,
        "kp": round(kp_f, 2),
        "kp_delta_3h": None,
        "a_index": a_index,
        "xray_flux": 0.0,
        "xray_class": "—",
        "xray_state": "Offline (HF-RX)",
        "xray_peak_6h": None,
        "xray_peak_class": "—",
        "solar_wind_kms": None,
        "imf_bz_nt": None,
        "imf_bt_nt": None,
        "scales": scales,
        "storm_alerts": storm_alerts,
        "kp_history": kp_history,
        "xray_series": [],
        "muf_24h": muf_24h,
        "propagation": {
            "solar_elevation_deg": round(el_now, 1),
            "is_day": is_day,
            "is_grayline": is_grayline,
            "fof2_mhz": fof2_now,
            "muf_mhz": round(muf_mhz, 1),
            "bands": bands_out,
        },
    }
    if vhf_status is not None:
        out["vhf_status"] = vhf_status
    return out


def _build_rx_wx_bundle(
    *,
    wire_b64: str,
    decoded: dict[str, Any],
    weather: dict[str, Any],
    space_wx: dict[str, Any],
    synoptic: dict[str, Any] | None,
) -> dict[str, Any]:
    loc = weather["location"]
    cur = weather["current"]
    prop = space_wx["propagation"]
    grid_48h = weather["grid_48h"]
    alerts = weather["alerts"]

    bundle: dict[str, Any] = {
        "v": 1,
        "ts": weather["fetched_at"],
        "qth": {
            "name": loc["name"],
            "grid": loc["grid"],
            "icao": loc["icao"],
            "lat": loc["lat"],
            "lon": loc["lon"],
        },
        "cur": {
            "tc": cur["temp_c"],
            "dc": cur["dewp_c"],
            "fc": cur["feels_c"],
            "rh": cur["humidity"],
            "hpa": cur["baro_hpa"],
            "dp3": cur["baro_trend_3h"],
            "wdir": cur["wind_dir_card"],
            "wkt": cur["wind_kt"],
            "gkt": cur["gust_kt"],
            "pp": cur["precip_prob"],
            "ceil": cur["ceiling_ft"],
            "vis": cur["visibility_sm"],
            "cat": cur["flight_cat"],
            "wx": cur["condition_abbr"],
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
            "sfi": space_wx["sfi"],
            "sn": space_wx["sunspots"],
            "kp": space_wx["kp"],
            "a": space_wx["a_index"],
            "xr": space_wx["xray_class"],
            "muf": prop["muf_mhz"],
            "b": {
                b["band"]: b["now"]
                for b in prop["bands"]
                if b["band"] in ("80m", "40m", "30m", "20m", "15m", "10m")
            },
        },
        "alrt": [
            {"ev": a.get("event"), "sev": a.get("severity"), "exp": a.get("expires")}
            for a in alerts[:4]
        ],
    }
    if synoptic:
        bundle["syn"] = {
            "hl": [[c["type"], c["lat"], c["lon"], c["hpa"]] for c in (synoptic.get("centers") or [])[:4]],
            "pr": [
                (synoptic.get("pressure_range") or {}).get("min_hpa"),
                (synoptic.get("pressure_range") or {}).get("max_hpa"),
            ],
        }

    compact_bytes = len(json.dumps(bundle, separators=(",", ":")).encode("utf-8"))
    pretty_bytes = len(json.dumps(bundle, indent=2).encode("utf-8"))
    raw_bytes = int(decoded["raw_bytes"])
    wire_bytes = int(decoded["wire_bytes"])
    comp_bytes = max(1, wire_bytes - 12)
    try:
        raw_wire = base64.b64decode(wire_b64.strip())
        if len(raw_wire) >= 8:
            comp_bytes = max(1, struct.unpack(">HH", raw_wire[4:8])[1])
    except Exception:
        pass

    dec_syn = decoded.get("synoptic")
    grid_dims = [int(dec_syn["ny"]), int(dec_syn["nx"])] if isinstance(dec_syn, dict) else [0, 0]
    f48_list = decoded.get("forecast_48h") or []
    tier_bytes: dict[str, int] = {
        "header_obs": 0,
        "forecast_48h": (1 + len(f48_list) * 15) if f48_list else 0,
        "synoptic_grid": 0,
    }
    if isinstance(dec_syn, dict):
        n_cells = int(dec_syn["ny"]) * int(dec_syn["nx"])
        tier_bytes["synoptic_grid"] = 14 + n_cells * 4 + 1 + len(dec_syn.get("centers") or []) * 7
    if isinstance(decoded.get("marine"), dict) and decoded["marine"].get("available"):
        tier_bytes["marine"] = 10
    tier_bytes["header_obs"] = max(
        0, raw_bytes - tier_bytes["forecast_48h"] - tier_bytes["synoptic_grid"] - tier_bytes.get("marine", 0)
    )

    return {
        "bundle": bundle,
        "metrics": {
            "pretty_bytes": pretty_bytes,
            "compact_json_bytes": compact_bytes,
            "zlib_bytes": comp_bytes,
            "fireball_l4_est_bytes": wire_bytes,
            "effective_ratio": round(pretty_bytes / max(1, wire_bytes), 1),
            "zlib_ratio": round(pretty_bytes / max(1, comp_bytes), 1),
            "hf_tx_time_s_4kbps": round((wire_bytes * 8.0) / _WX2_TX_BPS_4KBPS, 2),
            "codec_label": "wx_grid_v2 (HF-RX)",
        },
        "v2_binary": {
            "version": int(decoded.get("version") or WX_GRID_V2_VERSION),
            "wire_b64": wire_b64,
            "raw_bytes": raw_bytes,
            "compressed_bytes": comp_bytes,
            "wire_bytes": wire_bytes,
            "crc32_hex": decoded["crc32_hex"],
            "tx_time_s_4kbps": round((wire_bytes * 8.0) / _WX2_TX_BPS_4KBPS, 2),
            "tx_time_s_1200bps": round((wire_bytes * 8.0) / _WX2_TX_BPS_1200, 2),
            "compression_ratio": round(raw_bytes / max(1, comp_bytes), 2),
            "tier_bytes": tier_bytes,
            "grid_dims": grid_dims,
            "flags": int(decoded.get("flags") or 0),
        },
    }


def build_dashboard_from_rx_packet(packet: dict[str, Any]) -> dict[str, Any]:
    """Decode a stored HF-RX packet and reconstruct a full offline DashboardPayload."""
    wire_b64 = str(packet.get("wire_b64") or "").strip()
    decoded = decode_wx_grid_v2(wire_b64)

    packet_id = str(packet.get("id") or f"rx_{int(time.time())}_{decoded['crc32_hex'][:4].lower()}")
    from_callsign = str(packet.get("from_callsign") or "HF-PEER").strip().upper()
    src_tag = f"HF-RX:{from_callsign}"
    qth = decoded.get("qth") or {}
    lat = float(qth.get("lat") or 0.0)
    lon = float(qth.get("lon") or 0.0)
    grid = str(qth.get("grid") or latlon_to_maidenhead(lat, lon, 6))
    icao = str(qth.get("icao") or "").strip().upper() or None
    station_name = str(packet.get("station_name") or "").strip() or (f"{from_callsign} ({grid})" if grid else from_callsign)
    base_dt = _parse_iso_utc(qth.get("timestamp_iso"), fallback_ts=qth.get("timestamp"))
    fetched_at = base_dt.strftime("%Y-%m-%dT%H:%M:%SZ")

    location: dict[str, Any] = {
        "id": f"rx-{packet_id}",
        "name": station_name,
        "lat": round(lat, 5),
        "lon": round(lon, 5),
        "grid": grid,
        "icao": icao,
        "timezone": "UTC",
        "country_code": "",
        "region": f"HF-RX {from_callsign}",
    }

    cur = decoded.get("current") or {}
    temp_c = cur.get("temp_c")
    dewp_c = cur.get("dewp_c")
    feels_c = cur.get("feels_c")
    baro_hpa = cur.get("baro_hpa")
    baro_trend_3h = cur.get("baro_trend_3h")
    trend_arrow = "→"
    if isinstance(baro_trend_3h, (int, float)):
        if baro_trend_3h >= 0.8:
            trend_arrow = "▲"
        elif baro_trend_3h <= -0.8:
            trend_arrow = "▼"

    wind_dir_deg = cur.get("wind_dir_deg")
    wind_dir_card = compass_dir(wind_dir_deg) if isinstance(wind_dir_deg, (int, float)) else "VRB"
    wind_kt = round(float(cur["wind_kt"]), 1) if isinstance(cur.get("wind_kt"), (int, float)) else 0.0
    gust_kt = round(float(cur["gust_kt"]), 1) if isinstance(cur.get("gust_kt"), (int, float)) else None
    vis_sm = cur.get("visibility_sm")
    cond_abbr = str(cur.get("condition_abbr") or "")
    cond_label, _ = _condition_from_abbr(cond_abbr)
    precip_type = "Snow" if "SN" in cond_abbr.upper() else "Rain"
    is_day = solar_elevation_deg(lat, lon, base_dt) > -4.0

    hourly, grid_48h = _reconstruct_hourly_and_grid48(
        cur,
        decoded.get("forecast_48h") or [],
        base_dt,
    )

    alerts_out: list[dict[str, Any]] = []
    for idx, a in enumerate(decoded.get("alerts") or []):
        if not isinstance(a, dict):
            continue
        exp_ts = a.get("expires")
        exp_iso = (
            datetime.fromtimestamp(int(exp_ts), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            if isinstance(exp_ts, (int, float)) and exp_ts > 0
            else None
        )
        sev = str(a.get("severity") or "UNKNOWN").title()
        ev = str(a.get("event") or "Weather Advisory")
        alerts_out.append(
            {
                "id": f"rx-alert-{idx}",
                "event": ev,
                "severity": sev,
                "urgency": "Expected",
                "headline": ev,
                "description": (
                    f"Received via HF-RX from {from_callsign} "
                    f"({packet.get('mode', 'FIREBALL')}, CRC {decoded['crc32_hex']})."
                ),
                "instruction": "",
                "expires": exp_iso,
                "sender": src_tag,
                "source": src_tag,
            }
        )

    weather: dict[str, Any] = {
        "fetched_at": fetched_at,
        "location": location,
        "timezone": "UTC",
        "utc_offset_seconds": 0,
        "model": "wx_grid_v2",
        "current": {
            "temp_c": round(float(temp_c), 1) if isinstance(temp_c, (int, float)) else None,
            "temp_f": c_to_f(temp_c) if isinstance(temp_c, (int, float)) else None,
            "dewp_c": round(float(dewp_c), 1) if isinstance(dewp_c, (int, float)) else None,
            "dewp_f": c_to_f(dewp_c) if isinstance(dewp_c, (int, float)) else None,
            "feels_c": round(float(feels_c), 1) if isinstance(feels_c, (int, float)) else None,
            "feels_f": c_to_f(feels_c) if isinstance(feels_c, (int, float)) else None,
            "humidity": cur.get("rh"),
            "baro_hpa": round(float(baro_hpa), 1) if isinstance(baro_hpa, (int, float)) else None,
            "baro_inhg": hpa_to_inhg(baro_hpa) if isinstance(baro_hpa, (int, float)) else None,
            "baro_trend_3h": baro_trend_3h,
            "baro_trend_arrow": trend_arrow,
            "wind_dir_deg": wind_dir_deg,
            "wind_dir_card": wind_dir_card,
            "wind_kt": wind_kt,
            "wind_kmh": round(wind_kt * 1.852, 1),
            "gust_kt": gust_kt,
            "gust_kmh": round(gust_kt * 1.852, 1) if gust_kt is not None else None,
            "precip_prob": int(cur.get("precip_prob") or 0),
            "precip_type": precip_type,
            "precip_mm": 0.0,
            "snowfall_cm": 0.0,
            "ceiling_ft": cur.get("ceiling_ft"),
            "cloud_cover": _cloud_cover_from_abbr(cond_abbr),
            "cloud_cover_str": cond_abbr or "N/A",
            "visibility_sm": vis_sm,
            "visibility_km": round(float(vis_sm) * 1.60934, 1) if isinstance(vis_sm, (int, float)) else None,
            "condition": cond_label,
            "condition_abbr": cond_abbr,
            "flight_cat": cur.get("flight_cat") or "UNK",
            "is_day": is_day,
            "sunrise": "",
            "sunset": "",
            "sources": {
                "temp": src_tag,
                "baro": src_tag,
                "wind": src_tag,
                "sky": src_tag,
            },
        },
        "metar": None,
        "pws": None,
        "aqi": None,
        "alerts": alerts_out,
        "hourly": hourly,
        "grid_48h": grid_48h,
        "daily": [],
    }

    space_weather = _reconstruct_space_weather(
        decoded.get("space_weather") or {},
        lat=lat,
        lon=lon,
        base_dt=base_dt,
        fetched_at=fetched_at,
    )

    synoptic_payload: dict[str, Any] | None = None
    if isinstance(decoded.get("synoptic"), dict):
        synoptic_payload = _reconstruct_synoptic(
            decoded["synoptic"],
            center_lat=lat,
            center_lon=lon,
            from_callsign=from_callsign,
            fetched_at=fetched_at,
        )

    decoded_marine = decoded.get("marine")
    if isinstance(decoded_marine, dict) and decoded_marine.get("available"):
        marine: dict[str, Any] = {
            "available": True,
            "source": src_tag,
            "fetched_at": fetched_at,
            "current": dict(decoded_marine.get("current") or {}),
        }
    else:
        marine = {"available": False, "current": None}

    wx_bundle = _build_rx_wx_bundle(
        wire_b64=wire_b64,
        decoded=decoded,
        weather=weather,
        space_wx=space_weather,
        synoptic=synoptic_payload,
    )

    bulletins = generate_wx_bulletins(weather, space_weather)
    for b in bulletins:
        b["from"] = src_tag

    hf_rx_meta: dict[str, Any] = {
        "active": True,
        "packet_id": packet_id,
        "from_callsign": from_callsign,
        "station_name": station_name,
        "received_at": packet.get("received_at") or fetched_at,
        "freq_hz": int(packet.get("freq_hz") or 7074000),
        "mode": str(packet.get("mode") or "FIREBALL MCS 6"),
        "snr_db": packet.get("snr_db"),
        "wire_bytes": int(decoded["wire_bytes"]),
        "raw_bytes": int(decoded["raw_bytes"]),
        "crc32_hex": decoded["crc32_hex"],
    }

    return {
        "location": location,
        "weather": weather,
        "space_weather": space_weather,
        "synoptic": synoptic_payload,
        "marine": marine,
        "wx_bundle": wx_bundle,
        "bulletins": bulletins,
        "system": {
            "cpu_pct": 0.0,
            "mem_mb": 0.0,
            "latency_ms": 0,
        },
        "hf_rx_meta": hf_rx_meta,
    }
