"""Marine, offshore buoy, tide, and dive/small-craft safety provider."""
from __future__ import annotations

import asyncio
import math
import time
from collections import OrderedDict
from datetime import datetime, timezone
from typing import Any

import httpx

from .health import cached_status, parse_utc, status
from .maidenhead import haversine_km
from .weather import HEADERS, c_to_f, compass_dir, hpa_to_inhg

OPEN_METEO_MARINE_URL = "https://marine-api.open-meteo.com/v1/marine"
NDBC_LATEST_OBS_URL = "https://www.ndbc.noaa.gov/data/latest_obs/latest_obs.txt"
NOAA_COOPS_URL = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter"

_OM_TTL_S = 900.0
_NDBC_TTL_S = 900.0
_TIDE_TTL_S = 3600.0
_CACHE_MAX_ENTRIES = 64
_TIDE_MAX_DISTANCE_KM = 160.0
_BUOY_RECONCILE_KM = 60.0
_MARINE_AVAILABLE_BUOY_KM = 100.0

_MS_TO_KT = 1.943844
_M_TO_FT = 3.28084
_FT_TO_M = 0.3048
_KM_TO_NM = 0.539957

_MISS = object()

_OM_CACHE: OrderedDict[str, tuple[float, Any]] = OrderedDict()
_TIDE_CACHE: OrderedDict[str, tuple[float, Any]] = OrderedDict()
_NDBC_CACHE: tuple[float, list[dict[str, Any]]] | None = None

_OM_CURRENT_FIELDS = (
    "wave_height",
    "wave_direction",
    "wave_period",
    "wind_wave_height",
    "wind_wave_direction",
    "wind_wave_period",
    "swell_wave_height",
    "swell_wave_direction",
    "swell_wave_period",
    "sea_surface_temperature",
)
_OM_HOURLY_FIELDS = (
    "wave_height",
    "wave_direction",
    "wave_period",
    "swell_wave_height",
    "swell_wave_period",
    "wind_wave_height",
    "sea_surface_temperature",
)

# Verified against NOAA CO-OPS mdapi/prod/webapi/stations.json?type=tidepredictions
NOAA_TIDE_STATIONS: tuple[tuple[str, str, float, float], ...] = (
    # West Coast (CA, OR, WA)
    ("9410170", "San Diego (Broadway), CA", 32.7156, -117.1767),
    ("9410230", "La Jolla (Scripps Wharf), CA", 32.8669, -117.2571),
    ("9410660", "Los Angeles (Outer Harbor), CA", 33.7200, -118.2720),
    ("9411340", "Santa Barbara, CA", 34.4046, -119.6925),
    ("9412110", "Port San Luis, CA", 35.1689, -120.7542),
    ("9413450", "Monterey, CA", 36.6089, -121.8914),
    ("9414290", "San Francisco (Golden Gate), CA", 37.8063, -122.4659),
    ("9415020", "Point Reyes, CA", 37.9942, -122.9736),
    ("9418767", "Humboldt Bay (North Spit), CA", 40.7669, -124.2173),
    ("9431647", "Port Orford, OR", 42.7390, -124.4983),
    ("9432780", "Charleston, OR", 43.3450, -124.3220),
    ("9435380", "South Beach, OR", 44.6254, -124.0449),
    ("9439040", "Astoria (Tongue Point), OR", 46.2073, -123.7683),
    ("9440910", "Toke Point, WA", 46.7075, -123.9669),
    ("9443090", "Neah Bay, WA", 48.3707, -124.6016),
    ("9444090", "Port Angeles, WA", 48.1250, -123.4400),
    ("9444900", "Port Townsend, WA", 48.1112, -122.7597),
    ("9447130", "Seattle (Elliott Bay), WA", 47.6026, -122.3393),
    ("9449424", "Cherry Point, WA", 48.8627, -122.7586),
    # Alaska, Hawaii & Pacific
    ("9450460", "Ketchikan, AK", 55.3319, -131.6261),
    ("9451600", "Sitka, AK", 57.0511, -135.3441),
    ("9452210", "Juneau, AK", 58.2988, -134.4106),
    ("9454050", "Cordova, AK", 60.5583, -145.7530),
    ("9455920", "Anchorage (Knik Arm), AK", 61.2375, -149.8904),
    ("9457292", "Kodiak (Womens Bay), AK", 57.7317, -152.5120),
    ("9461380", "Adak Island (Sweeper Cove), AK", 51.8606, -176.6376),
    ("9462620", "Unalaska, AK", 53.8792, -166.5403),
    ("1611400", "Nawiliwili, HI", 21.9544, -159.3561),
    ("1612340", "Honolulu, HI", 21.3033, -157.8645),
    ("1615680", "Kahului, HI", 20.8949, -156.4690),
    ("1617760", "Hilo, HI", 19.7303, -155.0556),
    # East Coast (ME -> FL)
    ("8410140", "Eastport, ME", 44.9046, -66.9829),
    ("8413320", "Bar Harbor, ME", 44.3922, -68.2043),
    ("8418150", "Portland, ME", 43.6581, -70.2442),
    ("8443970", "Boston, MA", 42.3539, -71.0503),
    ("8447930", "Woods Hole, MA", 41.5236, -70.6711),
    ("8452660", "Newport, RI", 41.5043, -71.3261),
    ("8467150", "Bridgeport, CT", 41.1758, -73.1840),
    ("8510560", "Montauk, NY", 41.0483, -71.9594),
    ("8518750", "New York (The Battery), NY", 40.7006, -74.0142),
    ("8534720", "Atlantic City, NJ", 39.3567, -74.4181),
    ("8557380", "Lewes, DE", 38.7828, -75.1193),
    ("8570283", "Ocean City Inlet, MD", 38.3283, -75.0917),
    ("8594900", "Washington, DC", 38.8733, -77.0217),
    ("8638610", "Norfolk (Sewells Point), VA", 36.9428, -76.3286),
    ("8651370", "Duck Pier, NC", 36.1833, -75.7467),
    ("8658120", "Wilmington, NC", 34.2267, -77.9533),
    ("8661070", "Myrtle Beach (Springmaid Pier), SC", 33.6550, -78.9183),
    ("8665530", "Charleston, SC", 32.7808, -79.9236),
    ("8670870", "Fort Pulaski (Savannah), GA", 32.0347, -80.9030),
    ("8720218", "Mayport (Jacksonville), FL", 30.3982, -81.4279),
    ("8721604", "Port Canaveral, FL", 28.4158, -80.5931),
    ("8723214", "Miami (Virginia Key), FL", 25.7314, -80.1618),
    ("8724580", "Key West, FL", 24.5557, -81.8079),
    # Gulf Coast (FL -> TX) & Caribbean
    ("8725110", "Naples, FL", 26.1317, -81.8075),
    ("8726520", "Tampa Bay (St. Petersburg), FL", 27.7606, -82.6269),
    ("8727520", "Cedar Key, FL", 29.1350, -83.0317),
    ("8729108", "Panama City, FL", 30.1497, -85.6644),
    ("8729840", "Pensacola, FL", 30.4044, -87.2112),
    ("8735180", "Dauphin Island, AL", 30.2500, -88.0750),
    ("8747437", "Bay Waveland, MS", 30.3263, -89.3258),
    ("8761724", "Grand Isle, LA", 29.2633, -89.9567),
    ("8764227", "Amerada Pass, LA", 29.4496, -91.3381),
    ("8771450", "Galveston, TX", 29.3100, -94.7933),
    ("8775870", "Corpus Christi, TX", 27.5800, -97.2167),
    ("8779770", "Port Isabel, TX", 26.0612, -97.2155),
    ("9755371", "San Juan, PR", 18.4589, -66.1164),
)

_NOGO_ALERT_TERMS = (
    "hurricane warning",
    "tropical storm warning",
    "special marine warning",
    "hazardous seas warning",
    "high surf warning",
    "storm warning",
    "gale warning",
    "tsunami warning",
    "coastal flood warning",
    "rip current warning",
    "marine warning",
)
_CAUTION_ALERT_TERMS = (
    "small craft advisory",
    "high surf advisory",
    "beach hazards",
    "rip current",
    "coastal flood advisory",
    "coastal flood statement",
    "marine weather statement",
    "hazardous seas",
    "gale watch",
    "storm watch",
    "tropical storm watch",
    "hurricane watch",
)
_MARINE_ALERT_KEYWORDS = (
    "marine",
    "surf",
    "gale",
    "small craft",
    "hazardous seas",
    "coastal flood",
    "rip current",
    "tsunami",
    "hurricane",
    "tropical storm",
)


def _cache_get(cache: OrderedDict[str, tuple[float, Any]], key: str, ttl_s: float) -> Any:
    entry = cache.get(key)
    if entry is not None and (time.monotonic() - entry[0]) < ttl_s:
        cache.move_to_end(key)
        return entry[1]
    return _MISS


def _cache_get_stale(cache: OrderedDict[str, tuple[float, Any]], key: str) -> Any:
    entry = cache.get(key)
    if entry is not None:
        cache.move_to_end(key)
        return entry[1]
    return _MISS


def _cache_set(cache: OrderedDict[str, tuple[float, Any]], key: str, value: Any) -> Any:
    cache[key] = (time.monotonic(), value)
    cache.move_to_end(key)
    while len(cache) > _CACHE_MAX_ENTRIES:
        cache.popitem(last=False)
    return value


def _finite(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, str):
        s = val.strip()
        if not s or s.upper() in {"MM", "NA", "N/A", "NAN", "INF", "-INF"}:
            return None
        val = s
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _round_safe(val: Any, ndigits: int = 1) -> float | None:
    f = _finite(val)
    if f is None:
        return None
    return round(f, ndigits)


def _m_to_ft(meters: float | None) -> float | None:
    f = _finite(meters)
    return None if f is None else round(f * _M_TO_FT, 1)


def _ms_to_kt(ms: float | None) -> float | None:
    f = _finite(ms)
    return None if f is None else round(f * _MS_TO_KT, 1)


def _c_to_f_safe(c: float | None) -> float | None:
    f = _finite(c)
    return None if f is None else c_to_f(f)


def _dir_card_safe(deg: float | None) -> str | None:
    f = _finite(deg)
    return None if f is None else compass_dir(f)


def _arr_get(arr: Any, idx: int) -> Any:
    if isinstance(arr, list) and 0 <= idx < len(arr):
        return arr[idx]
    return None


def beaufort_scale(wind_kt: float | None) -> dict[str, Any]:
    """Map sustained wind speed in knots to WMO Beaufort force (0..12) and label."""
    w = _finite(wind_kt)
    if w is None or w < 0.0:
        w = 0.0
    thresholds = (
        (1.0, 0, "Calm"),
        (4.0, 1, "Light Air"),
        (7.0, 2, "Light Breeze"),
        (11.0, 3, "Gentle Breeze"),
        (17.0, 4, "Moderate Breeze"),
        (22.0, 5, "Fresh Breeze"),
        (28.0, 6, "Strong Breeze"),
        (34.0, 7, "Near Gale"),
        (41.0, 8, "Gale"),
        (48.0, 9, "Strong Gale"),
        (56.0, 10, "Storm"),
        (64.0, 11, "Violent Storm"),
    )
    for limit, force, label in thresholds:
        if w < limit:
            return {"force": force, "label": label}
    return {"force": 12, "label": "Hurricane"}


def douglas_sea_scale(wave_m: float | None) -> dict[str, Any]:
    """Map significant wave height in meters to Douglas sea scale code (0..9) and label."""
    h = _finite(wave_m)
    if h is None:
        return {"code": None, "label": "Unknown"}
    if h <= 0.0:
        return {"code": 0, "label": "Glassy"}
    thresholds = (
        (0.1, 1, "Calm"),
        (0.5, 2, "Smooth"),
        (1.25, 3, "Slight"),
        (2.5, 4, "Moderate"),
        (4.0, 5, "Rough"),
        (6.0, 6, "Very Rough"),
        (9.0, 7, "High"),
        (14.0, 8, "Very High"),
    )
    for limit, code, label in thresholds:
        if h < limit:
            return {"code": code, "label": label}
    if h == 14.0:
        return {"code": 8, "label": "Very High"}
    return {"code": 9, "label": "Phenomenal"}


def compute_marine_safety(
    wave_m: float | None,
    swell_period_s: float | None,
    wind_kt: float | None,
    gust_kt: float | None,
    sst_c: float | None,
    alerts: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Compute dive/small-craft operational safety rating (GO / CAUTION / NO-GO)."""
    wave = _finite(wave_m)
    period = _finite(swell_period_s)
    wind = _finite(wind_kt)
    gust = _finite(gust_kt)
    sst = _finite(sst_c)

    level = 0  # 0=GO, 1=CAUTION, 2=NO-GO
    reasons: list[str] = []

    if wave is not None:
        if wave >= 2.5:
            level = max(level, 2)
            reasons.append(f"Heavy seas ({wave:.1f} m / {wave * _M_TO_FT:.1f} ft >= 2.5 m)")
        elif wave >= 1.5:
            level = max(level, 1)
            reasons.append(f"Moderate seas ({wave:.1f} m / {wave * _M_TO_FT:.1f} ft)")

    if wind is not None:
        if wind >= 25.0:
            level = max(level, 2)
            reasons.append(f"High sustained wind ({wind:.0f} kt >= 25 kt)")
        elif wind >= 15.0:
            level = max(level, 1)
            reasons.append(f"Fresh wind ({wind:.0f} kt)")

    if gust is not None:
        if gust >= 33.0:
            level = max(level, 2)
            reasons.append(f"Gale-force gusts ({gust:.0f} kt >= 33 kt)")
        elif gust >= 20.0:
            level = max(level, 1)
            reasons.append(f"Gusty winds ({gust:.0f} kt)")

    if period is not None and 0.0 < period < 7.0 and (wave is None or wave >= 0.6):
        level = max(level, 1)
        reasons.append(f"Short steep swell period ({period:.1f} s < 7 s)")

    if sst is not None:
        sst_f = c_to_f(sst)
        if sst < 6.0:
            level = max(level, 1)
            reasons.append(f"Extreme cold water ({sst:.1f} C / {sst_f:.1f} F) — cold-shock hazard")
        elif sst < 12.0:
            reasons.append(f"Cold water ({sst:.1f} C / {sst_f:.1f} F) — thermal protection required")

    for alert in alerts or ():
        if not isinstance(alert, dict):
            continue
        event = str(alert.get("event") or "").strip()
        headline = str(alert.get("headline") or "").strip()
        severity = str(alert.get("severity") or "").strip().lower()
        text = f"{event} {headline}".lower()
        is_marine = any(kw in text for kw in _MARINE_ALERT_KEYWORDS)
        if any(term in text for term in _NOGO_ALERT_TERMS) or (
            is_marine and ("warning" in text or severity in {"extreme", "severe"})
        ):
            level = max(level, 2)
            reasons.append(f"Active alert: {event or headline or 'Marine/Surf Warning'}")
        elif any(term in text for term in _CAUTION_ALERT_TERMS):
            level = max(level, 1)
            reasons.append(f"Active advisory: {event or headline or 'Marine Advisory'}")

    if level < 2 and (wind is None or wave is None or alerts is None):
        rating, tone = "INSUFFICIENT DATA", "warn"
        summary = "Wave, wind and current advisory coverage are required."
        reasons.extend(label for value, label in (
            (wave, "Wave height unavailable"), (wind, "Wind unavailable"), (alerts, "Alert status unknown")
        ) if value is None)
    elif level == 2:
        rating, tone = "NO-GO", "err"
        summary = "Hazardous marine conditions — avoid small-craft/dive ops."
    elif level == 1:
        rating, tone = "CAUTION", "warn"
        summary = "Marginal marine conditions — experienced crews and extra margin advised."
    else:
        rating, tone = "GO", "ok"
        summary = "Favorable sea state and wind for small-craft/dive ops."
        if not reasons:
            reasons.append("Waves below 1.5 m and winds below 15 kt with no active marine warnings.")

    return {
        "rating": rating,
        "tone": tone,
        "summary": summary,
        "reasons": reasons,
    }


async def fetch_open_meteo_marine(
    lat: float,
    lon: float,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any] | None:
    """Fetch Open-Meteo Marine wave, swell, wind-wave, and SST data (None if inland)."""
    cache_key = f"om_marine:{lat:.2f},{lon:.2f}"
    cached = _cache_get(_OM_CACHE, cache_key, _OM_TTL_S)
    if cached is not _MISS:
        return cached

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(headers=HEADERS, timeout=15.0)
    try:
        r = await client.get(
            OPEN_METEO_MARINE_URL,
            params={
                "latitude": round(lat, 4),
                "longitude": round(lon, 4),
                "current": ",".join(_OM_CURRENT_FIELDS),
                "hourly": ",".join(_OM_HOURLY_FIELDS),
                "forecast_days": 3,
                "timezone": "auto",
            },
        )
        if r.status_code != 200:
            stale = _cache_get_stale(_OM_CACHE, cache_key)
            return None if stale is _MISS else stale
        data = r.json()
        if not isinstance(data, dict):
            stale = _cache_get_stale(_OM_CACHE, cache_key)
            return None if stale is _MISS else stale

        cur = data.get("current") or {}
        if not isinstance(cur, dict) or not any(k in cur for k in _OM_CURRENT_FIELDS):
            stale = _cache_get_stale(_OM_CACHE, cache_key)
            return None if stale is _MISS else stale
        if all(_finite(cur.get(k)) is None for k in _OM_CURRENT_FIELDS):
            return _cache_set(_OM_CACHE, cache_key, None)

        wave_m = _round_safe(cur.get("wave_height"), 2)
        wave_dir = _round_safe(cur.get("wave_direction"), 0)
        wind_wave_m = _round_safe(cur.get("wind_wave_height"), 2)
        wind_wave_dir = _round_safe(cur.get("wind_wave_direction"), 0)
        swell_m = _round_safe(cur.get("swell_wave_height"), 2)
        swell_dir = _round_safe(cur.get("swell_wave_direction"), 0)
        sst_c = _round_safe(cur.get("sea_surface_temperature"), 1)

        hourly_raw = data.get("hourly") or {}
        times = hourly_raw.get("time") or []
        hourly: list[dict[str, Any]] = []
        for idx, ts in enumerate(times):
            hw = _round_safe(_arr_get(hourly_raw.get("wave_height"), idx), 2)
            hdir = _round_safe(_arr_get(hourly_raw.get("wave_direction"), idx), 0)
            hper = _round_safe(_arr_get(hourly_raw.get("wave_period"), idx), 1)
            hsw = _round_safe(_arr_get(hourly_raw.get("swell_wave_height"), idx), 2)
            hswp = _round_safe(_arr_get(hourly_raw.get("swell_wave_period"), idx), 1)
            hww = _round_safe(_arr_get(hourly_raw.get("wind_wave_height"), idx), 2)
            hsst = _round_safe(_arr_get(hourly_raw.get("sea_surface_temperature"), idx), 1)
            hourly.append(
                {
                    "time": ts,
                    "wave_m": hw,
                    "wave_ft": _m_to_ft(hw),
                    "wave_dir_deg": int(hdir) if hdir is not None else None,
                    "wave_dir_card": _dir_card_safe(hdir),
                    "wave_period_s": hper,
                    "swell_wave_m": hsw,
                    "swell_wave_ft": _m_to_ft(hsw),
                    "swell_wave_period_s": hswp,
                    "wind_wave_m": hww,
                    "wind_wave_ft": _m_to_ft(hww),
                    "sst_c": hsst,
                    "sst_f": _c_to_f_safe(hsst),
                }
            )

        payload: dict[str, Any] = {
            "available": True,
            "time": cur.get("time"),
            "timezone": data.get("timezone") or "UTC",
            "utc_offset_seconds": int(_finite(data.get("utc_offset_seconds")) or 0),
            "wave_m": wave_m,
            "wave_ft": _m_to_ft(wave_m),
            "wave_dir_deg": int(wave_dir) if wave_dir is not None else None,
            "wave_dir_card": _dir_card_safe(wave_dir),
            "wave_period_s": _round_safe(cur.get("wave_period"), 1),
            "wind_wave_m": wind_wave_m,
            "wind_wave_ft": _m_to_ft(wind_wave_m),
            "wind_wave_dir_deg": int(wind_wave_dir) if wind_wave_dir is not None else None,
            "wind_wave_dir_card": _dir_card_safe(wind_wave_dir),
            "wind_wave_period_s": _round_safe(cur.get("wind_wave_period"), 1),
            "swell_wave_m": swell_m,
            "swell_wave_ft": _m_to_ft(swell_m),
            "swell_wave_dir_deg": int(swell_dir) if swell_dir is not None else None,
            "swell_wave_dir_card": _dir_card_safe(swell_dir),
            "swell_wave_period_s": _round_safe(cur.get("swell_wave_period"), 1),
            "sst_c": sst_c,
            "sst_f": _c_to_f_safe(sst_c),
            "hourly": hourly,
        }
        return _cache_set(_OM_CACHE, cache_key, payload)
    except Exception:
        stale = _cache_get_stale(_OM_CACHE, cache_key)
        return None if stale is _MISS else stale
    finally:
        if close_client:
            await client.aclose()


def _parse_ndbc_latest_obs(text: str) -> list[dict[str, Any]]:
    """Parse NOAA NDBC latest_obs.txt into normalized station observation dicts."""
    lines = text.splitlines()
    if not lines:
        return []

    default_cols = [
        "STN", "LAT", "LON", "YYYY", "MM", "DD", "hh", "mm",
        "WDIR", "WSPD", "GST", "WVHT", "DPD", "APD", "MWD",
        "PRES", "PTDY", "ATMP", "WTMP", "DEWP", "VIS", "TIDE",
    ]
    col_idx = {name: i for i, name in enumerate(default_cols)}
    for line in lines[:3]:
        if line.startswith("#STN"):
            cols = line.lstrip("#").split()
            col_idx = {name: i for i, name in enumerate(cols)}
            break

    def col(parts: list[str], name: str) -> str | None:
        i = col_idx.get(name)
        if i is not None and 0 <= i < len(parts):
            return parts[i]
        return None

    buoys: list[dict[str, Any]] = []
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 12:
            continue
        stn = col(parts, "STN")
        lat = _finite(col(parts, "LAT"))
        lon = _finite(col(parts, "LON"))
        if not stn or lat is None or lon is None:
            continue

        yr = _finite(col(parts, "YYYY"))
        mo = _finite(col(parts, "MM"))
        dy = _finite(col(parts, "DD"))
        hr = _finite(col(parts, "hh"))
        mn = _finite(col(parts, "mm"))
        obs_time = None
        if None not in (yr, mo, dy, hr, mn):
            obs_time = f"{int(yr):04d}-{int(mo):02d}-{int(dy):02d}T{int(hr):02d}:{int(mn):02d}:00Z"

        wdir = _round_safe(col(parts, "WDIR"), 0)
        wave_m = _round_safe(col(parts, "WVHT"), 2)
        dpd_raw = _finite(col(parts, "DPD"))
        dom_period_s = round(dpd_raw, 1) if (dpd_raw is not None and dpd_raw > 0.0) else None
        pres_hpa = _round_safe(col(parts, "PRES"), 1)
        atmp_c = _round_safe(col(parts, "ATMP"), 1)
        wtmp_c = _round_safe(col(parts, "WTMP"), 1)

        buoys.append(
            {
                "station_id": stn,
                "lat": round(lat, 4),
                "lon": round(lon, 4),
                "obs_time": obs_time,
                "wind_dir_deg": int(wdir) if wdir is not None else None,
                "wind_dir_card": _dir_card_safe(wdir),
                "wind_kt": _ms_to_kt(col(parts, "WSPD")),
                "gust_kt": _ms_to_kt(col(parts, "GST")),
                "wave_m": wave_m,
                "wave_ft": _m_to_ft(wave_m),
                "dom_period_s": dom_period_s,
                "pressure_hpa": pres_hpa,
                "pressure_inhg": hpa_to_inhg(pres_hpa),
                "air_temp_c": atmp_c,
                "air_temp_f": _c_to_f_safe(atmp_c),
                "water_temp_c": wtmp_c,
                "water_temp_f": _c_to_f_safe(wtmp_c),
            }
        )
    return buoys


async def _fetch_all_ndbc_buoys(client: httpx.AsyncClient | None = None) -> list[dict[str, Any]]:
    """Fetch and globally cache NOAA NDBC latest_obs.txt with stale-on-error fallback."""
    global _NDBC_CACHE
    if _NDBC_CACHE is not None and (time.monotonic() - _NDBC_CACHE[0]) < _NDBC_TTL_S:
        return _NDBC_CACHE[1]

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(headers=HEADERS, timeout=15.0)
    try:
        r = await client.get(NDBC_LATEST_OBS_URL)
        if r.status_code != 200:
            return _NDBC_CACHE[1] if _NDBC_CACHE is not None else []
        parsed = _parse_ndbc_latest_obs(r.text)
        if not parsed:
            return _NDBC_CACHE[1] if _NDBC_CACHE is not None else []
        _NDBC_CACHE = (time.monotonic(), parsed)
        return parsed
    except Exception:
        return _NDBC_CACHE[1] if _NDBC_CACHE is not None else []
    finally:
        if close_client:
            await client.aclose()


async def fetch_nearby_ndbc_buoys(
    lat: float,
    lon: float,
    radius_km: float = 350.0,
    limit: int = 8,
    client: httpx.AsyncClient | None = None,
) -> list[dict[str, Any]]:
    """Return nearest live NOAA NDBC buoys within radius_km sorted by distance."""
    buoys = await _fetch_all_ndbc_buoys(client=client)
    hits: list[tuple[float, dict[str, Any]]] = []
    for b in buoys:
        dist_km = haversine_km(lat, lon, b["lat"], b["lon"])
        if dist_km <= radius_km:
            row = dict(b)
            row["distance_km"] = round(dist_km, 1)
            row["distance_nm"] = round(dist_km * _KM_TO_NM, 1)
            hits.append((dist_km, row))
    hits.sort(key=lambda item: item[0])
    return [row for _, row in hits[:limit]]


async def get_ndbc_buoys_in_bounds(
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    limit: int = 24,
    client: httpx.AsyncClient | None = None,
) -> list[dict[str, Any]]:
    """Return live NDBC buoys inside the given map bounding box for synoptic pin plotting."""
    buoys = await _fetch_all_ndbc_buoys(client=client)
    lo_lat, hi_lat = min(lat_min, lat_max), max(lat_min, lat_max)
    wraps_antimeridian = lon_min > lon_max
    center_lat = (lo_lat + hi_lat) / 2.0
    if wraps_antimeridian:
        center_lon = (((lon_min + (lon_max + 360.0)) / 2.0 + 180.0) % 360.0) - 180.0
    else:
        center_lon = (lon_min + lon_max) / 2.0

    hits: list[tuple[tuple[int, int, int, float], dict[str, Any]]] = []
    for b in buoys:
        blat, blon = b["lat"], b["lon"]
        if not (lo_lat <= blat <= hi_lat):
            continue
        in_lon = (blon >= lon_min or blon <= lon_max) if wraps_antimeridian else (lon_min <= blon <= lon_max)
        if not in_lon:
            continue
        dist_km = haversine_km(center_lat, center_lon, blat, blon)
        row = dict(b)
        row["distance_km"] = round(dist_km, 1)
        row["distance_nm"] = round(dist_km * _KM_TO_NM, 1)
        score = (
            1 if row["wave_m"] is not None else 0,
            1 if row["wind_kt"] is not None else 0,
            1 if row["water_temp_c"] is not None else 0,
            -dist_km,
        )
        hits.append((score, row))

    hits.sort(key=lambda item: item[0], reverse=True)
    return [row for _, row in hits[:limit]]


def _parse_coops_time(t_str: str) -> tuple[str, datetime] | None:
    try:
        dt = datetime.strptime(t_str.strip(), "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None
    return dt.strftime("%Y-%m-%dT%H:%M:00Z"), dt


def _attach_next_tide(payload: dict[str, Any]) -> dict[str, Any]:
    now_utc = datetime.now(timezone.utc)
    next_tide = None
    for pred in payload["predictions"]:
        try:
            dt = datetime.strptime(pred["time_utc"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        except (KeyError, TypeError, ValueError):
            continue
        if dt >= now_utc:
            next_tide = dict(pred)
            break
    out = dict(payload)
    out["predictions"] = [dict(p) for p in payload["predictions"]]
    out["next_tide"] = next_tide
    return out


async def fetch_noaa_tides(
    lat: float,
    lon: float,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any] | None:
    """Fetch 48h NOAA CO-OPS High/Low tide predictions if within 160 km of a curated station."""
    nearest_station: tuple[str, str, float, float] | None = None
    nearest_dist = math.inf
    for stn in NOAA_TIDE_STATIONS:
        d = haversine_km(lat, lon, stn[2], stn[3])
        if d < nearest_dist:
            nearest_dist = d
            nearest_station = stn

    if nearest_station is None or nearest_dist > _TIDE_MAX_DISTANCE_KM:
        return None

    station_id, station_name, _, _ = nearest_station
    begin_date = datetime.now(timezone.utc).strftime("%Y%m%d")
    cache_key = f"tides:{station_id}:{begin_date}"

    cached = _cache_get(_TIDE_CACHE, cache_key, _TIDE_TTL_S)
    if cached is not _MISS and cached is not None:
        return _attach_next_tide({**cached, "distance_km": round(nearest_dist, 1)})

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(headers=HEADERS, timeout=15.0)
    try:
        r = await client.get(
            NOAA_COOPS_URL,
            params={
                "product": "predictions",
                "datum": "MLLW",
                "time_zone": "gmt",
                "interval": "hilo",
                "units": "english",
                "format": "json",
                "station": station_id,
                "begin_date": begin_date,
                "range": 48,
            },
        )
        if r.status_code != 200:
            stale = _cache_get_stale(_TIDE_CACHE, cache_key)
            if stale is not _MISS and stale is not None:
                return _attach_next_tide({**stale, "distance_km": round(nearest_dist, 1)})
            return None

        data = r.json()
        raw_preds = data.get("predictions") if isinstance(data, dict) else None
        if not isinstance(raw_preds, list) or not raw_preds:
            stale = _cache_get_stale(_TIDE_CACHE, cache_key)
            if stale is not _MISS and stale is not None:
                return _attach_next_tide({**stale, "distance_km": round(nearest_dist, 1)})
            return None

        predictions: list[dict[str, Any]] = []
        for item in raw_preds:
            if not isinstance(item, dict):
                continue
            parsed_t = _parse_coops_time(str(item.get("t") or ""))
            height_ft = _finite(item.get("v"))
            tide_type = str(item.get("type") or "").strip().upper()
            if parsed_t is None or height_ft is None or tide_type not in {"H", "L"}:
                continue
            predictions.append(
                {
                    "time_utc": parsed_t[0],
                    "height_ft": round(height_ft, 2),
                    "height_m": round(height_ft * _FT_TO_M, 2),
                    "type": tide_type,
                }
            )

        if not predictions:
            return None

        base_payload = {
            "station_id": station_id,
            "station_name": station_name,
            "distance_km": round(nearest_dist, 1),
            "datum": "MLLW",
            "predictions": predictions,
        }
        _cache_set(_TIDE_CACHE, cache_key, base_payload)
        return _attach_next_tide(base_payload)
    except Exception:
        stale = _cache_get_stale(_TIDE_CACHE, cache_key)
        if stale is not _MISS and stale is not None:
            return _attach_next_tide({**stale, "distance_km": round(nearest_dist, 1)})
        return None
    finally:
        if close_client:
            await client.aclose()


def _slice_hourly_48h(om: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not om:
        return []
    hourly = om.get("hourly") or []
    if not hourly:
        return []
    cur_hour_prefix = str(om.get("time") or "")[:13]
    start_idx = 0
    if len(cur_hour_prefix) == 13:
        for i, row in enumerate(hourly):
            if str(row.get("time") or "")[:13] >= cur_hour_prefix:
                start_idx = i
                break
    sliced: list[dict[str, Any]] = []
    for off, row in enumerate(hourly[start_idx : start_idx + 48]):
        d = dict(row)
        d["offset_h"] = off
        d.setdefault("swell_m", d.get("swell_wave_m"))
        d.setdefault("swell_ft", d.get("swell_wave_ft"))
        d.setdefault("swell_period_s", d.get("swell_wave_period_s"))
        sliced.append(d)
    return sliced


async def get_marine_conditions(
    lat: float,
    lon: float,
    wind_kt: float | None = None,
    gust_kt: float | None = None,
    alerts: list[dict[str, Any]] | None = None,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Fetch and reconcile Open-Meteo Marine, NDBC buoys, and NOAA CO-OPS tides concurrently."""
    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(headers=HEADERS, timeout=15.0)
    try:
        om_res, buoys_res, tides_res = await asyncio.gather(
            fetch_open_meteo_marine(lat, lon, client=client),
            fetch_nearby_ndbc_buoys(lat, lon, client=client),
            fetch_noaa_tides(lat, lon, client=client),
            return_exceptions=True,
        )
    finally:
        if close_client:
            await client.aclose()

    om = None if isinstance(om_res, BaseException) else om_res
    buoys = [] if isinstance(buoys_res, BaseException) or buoys_res is None else buoys_res
    tides = None if isinstance(tides_res, BaseException) else tides_res

    nearest_buoy = buoys[0] if buoys else None
    buoy_close = nearest_buoy is not None and nearest_buoy["distance_km"] <= _BUOY_RECONCILE_KM
    buoy_in_range = nearest_buoy is not None and nearest_buoy["distance_km"] <= _MARINE_AVAILABLE_BUOY_KM

    available = bool(om is not None or buoy_in_range or tides is not None)

    sources: dict[str, str | None] = {"wave": None, "sst": None, "wind": None}

    wave_m = om["wave_m"] if om else None
    if wave_m is not None:
        sources["wave"] = "OPEN-METEO"
    elif buoy_close and nearest_buoy["wave_m"] is not None:
        wave_m = nearest_buoy["wave_m"]
        sources["wave"] = f"NDBC:{nearest_buoy['station_id']}"

    sst_c = om["sst_c"] if om else None
    if sst_c is not None:
        sources["sst"] = "OPEN-METEO"
    elif buoy_close and nearest_buoy["water_temp_c"] is not None:
        sst_c = nearest_buoy["water_temp_c"]
        sources["sst"] = f"NDBC:{nearest_buoy['station_id']}"

    wave_period_s = om["wave_period_s"] if om else None
    if wave_period_s is None and buoy_close and nearest_buoy["dom_period_s"] is not None:
        wave_period_s = nearest_buoy["dom_period_s"]

    swell_period_s = om["swell_wave_period_s"] if om else None
    if swell_period_s is None:
        swell_period_s = wave_period_s

    eff_wind = _finite(wind_kt)
    eff_gust = _finite(gust_kt)
    if eff_wind is None and buoy_close and nearest_buoy["wind_kt"] is not None:
        eff_wind = nearest_buoy["wind_kt"]
        if eff_gust is None:
            eff_gust = nearest_buoy["gust_kt"]
        sources["wind"] = f"NDBC:{nearest_buoy['station_id']}"
    elif eff_wind is not None:
        sources["wind"] = "INPUT"

    current: dict[str, Any] = {
        "wave_m": wave_m,
        "wave_ft": _m_to_ft(wave_m),
        "wave_dir_deg": om["wave_dir_deg"] if om else None,
        "wave_dir_card": om["wave_dir_card"] if om else None,
        "wave_period_s": wave_period_s,
        "wind_wave_m": om["wind_wave_m"] if om else None,
        "wind_wave_ft": om["wind_wave_ft"] if om else None,
        "wind_wave_dir_deg": om["wind_wave_dir_deg"] if om else None,
        "wind_wave_dir_card": om["wind_wave_dir_card"] if om else None,
        "wind_wave_period_s": om["wind_wave_period_s"] if om else None,
        "swell_wave_m": om["swell_wave_m"] if om else None,
        "swell_wave_ft": om["swell_wave_ft"] if om else None,
        "swell_wave_dir_deg": om["swell_wave_dir_deg"] if om else None,
        "swell_wave_dir_card": om["swell_wave_dir_card"] if om else None,
        "swell_wave_period_s": swell_period_s,
        "swell_m": om["swell_wave_m"] if om else None,
        "swell_ft": om["swell_wave_ft"] if om else None,
        "swell_dir_deg": om["swell_wave_dir_deg"] if om else None,
        "swell_dir_card": om["swell_wave_dir_card"] if om else None,
        "swell_period_s": swell_period_s,
        "sst_c": sst_c,
        "sst_f": _c_to_f_safe(sst_c),
        "wind_kt": round(eff_wind, 1) if eff_wind is not None else None,
        "gust_kt": round(eff_gust, 1) if eff_gust is not None else None,
        "beaufort": beaufort_scale(eff_wind),
        "douglas": douglas_sea_scale(wave_m),
        "sources": sources,
    }

    # Track the actual wave source. A new dashboard or tide prediction cannot
    # renew a cached wave or buoy observation.
    wave_health = status("Waves")
    if sources["wave"] == "OPEN-METEO":
        wave_health = cached_status(
            "Open-Meteo Marine", _OM_CACHE.get(f"om_marine:{lat:.2f},{lon:.2f}"), int(_OM_TTL_S)
        )
    elif sources["wave"] and nearest_buoy:
        observed = parse_utc(nearest_buoy.get("obs_time"))
        wave_health = cached_status(
            sources["wave"], _NDBC_CACHE if observed else None, int(_NDBC_TTL_S),
            observed=observed, max_age=7200,
        )
    if available:
        safety = compute_marine_safety(
            wave_m=wave_m,
            swell_period_s=swell_period_s,
            wind_kt=eff_wind,
            gust_kt=eff_gust,
            sst_c=sst_c,
            alerts=alerts if wave_health["state"] == "fresh" else None,
        )
    else:
        safety = {
            "rating": "N/A",
            "tone": "ok",
            "summary": "Inland location — marine data unavailable.",
            "reasons": ["No Open-Meteo marine coverage, tide station, or buoy within 100 km."],
        }

    return {
        "available": available,
        "fetched_at": wave_health["received_at"],
        "wave_health": wave_health,
        "current": current,
        "safety": safety,
        "nearest_buoy": nearest_buoy,
        "buoys": buoys,
        "tides": tides,
        "hourly_48h": _slice_hourly_48h(om),
    }
