"""Live weather provider: Open-Meteo Forecast & AQI + NOAA METAR/TAF + NWS Alerts."""
from __future__ import annotations

from collections import OrderedDict
from collections.abc import Awaitable, Callable
import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from .health import cached_status, number, parse_utc, status
from .geocoding import find_nearest_metar_station
from .sager import forecast as sager_forecast

HEADERS = {"User-Agent": "Aurnix-Skywave/1.0 (contact: kb3fkj@gmail.com)"}

# Bounded LRU/TTL in-memory cache keyed by (kind, key)
_CACHE_MAX_ENTRIES = 128
_CACHE: OrderedDict[str, tuple[float, Any, datetime]] = OrderedDict()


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


def _cache_set(key: str, value: Any) -> Any:
    _CACHE[key] = (time.monotonic(), value, datetime.now(timezone.utc))
    _CACHE.move_to_end(key)
    while len(_CACHE) > _CACHE_MAX_ENTRIES:
        _CACHE.popitem(last=False)
    return value


def _arr_get(arr: Any, idx: int, default: Any = None) -> Any:
    if isinstance(arr, list) and 0 <= idx < len(arr):
        return arr[idx]
    return default


WMO_CODES: dict[int, tuple[str, str]] = {
    0: ("Clear Sky", "CLR"),
    1: ("Mainly Clear", "FEW"),
    2: ("Partly Cloudy", "SCT"),
    3: ("Overcast", "OVC"),
    45: ("Fog", "FG"),
    48: ("Rime Fog", "FZFG"),
    51: ("Light Drizzle", "DZ-"),
    53: ("Moderate Drizzle", "DZ"),
    55: ("Dense Drizzle", "DZ+"),
    56: ("Light Freezing Drizzle", "FZDZ"),
    57: ("Heavy Freezing Drizzle", "FZDZ+"),
    61: ("Light Rain", "RA-"),
    63: ("Moderate Rain", "RA"),
    65: ("Heavy Rain", "RA+"),
    66: ("Light Freezing Rain", "FZRA"),
    67: ("Heavy Freezing Rain", "FZRA+"),
    71: ("Light Snow", "SN-"),
    73: ("Moderate Snow", "SN"),
    75: ("Heavy Snow", "SN+"),
    77: ("Snow Grains", "SG"),
    80: ("Light Rain Showers", "SHRA-"),
    81: ("Rain Showers", "SHRA"),
    82: ("Heavy Rain Showers", "SHRA+"),
    85: ("Light Snow Showers", "SHSN-"),
    86: ("Heavy Snow Showers", "SHSN+"),
    95: ("Thunderstorm", "TSRA"),
    96: ("Thunderstorm w/ Hail", "TSGR"),
    99: ("Severe Thunderstorm", "TSGR+"),
}


def compass_dir(deg: float | None) -> str:
    if deg is None:
        return "VRB"
    dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]
    return dirs[int(((deg % 360) + 11.25) // 22.5) % 16]


def c_to_f(c: float | None) -> float | None:
    return None if c is None else round(c * 9.0 / 5.0 + 32.0, 1)


def kmh_to_kt(kmh: float | None) -> float | None:
    return None if kmh is None else round(kmh * 0.539957, 1)


def m_to_sm(meters: float | None) -> float | None:
    return None if meters is None else round(meters / 1609.344, 1)


def hpa_to_inhg(hpa: float | None) -> float | None:
    return None if hpa is None else round(hpa * 0.02952998, 2)


_PRECIP_WMO_CODES = {
    45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67,
    71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99,
}

_METAR_SKY_MAP: dict[str, tuple[str, str]] = {
    "CLR": ("Clear Sky", "CLR"),
    "SKC": ("Clear Sky", "CLR"),
    "CAVOK": ("Clear Sky", "CLR"),
    "FEW": ("Mostly Clear", "FEW"),
    "SCT": ("Partly Cloudy", "SCT"),
    "BKN": ("Mostly Cloudy", "BKN"),
    "OVC": ("Overcast", "OVC"),
    "OVX": ("Overcast", "OVC"),
    "VV": ("Obscured", "VV"),
}

_COVER_RANK: dict[str, int] = {
    "CLR": 0,
    "SKC": 0,
    "CAVOK": 0,
    "FEW": 1,
    "SCT": 2,
    "BKN": 3,
    "OVC": 4,
    "OVX": 4,
    "VV": 5,
}

_WX_DESC: dict[str, str] = {
    "MI": "Shallow",
    "BC": "Patchy",
    "PR": "Partial",
    "DR": "Drifting",
    "BL": "Blowing",
    "SH": "Showers",
    "TS": "Thunderstorm",
    "FZ": "Freezing",
}

_WX_PHENOM: dict[str, str] = {
    "DZ": "Drizzle",
    "RA": "Rain",
    "SN": "Snow",
    "SG": "Snow Grains",
    "IC": "Ice Crystals",
    "PL": "Ice Pellets",
    "GR": "Hail",
    "GS": "Small Hail",
    "UP": "Unknown Precip",
    "BR": "Mist",
    "FG": "Fog",
    "FU": "Smoke",
    "VA": "Volcanic Ash",
    "DU": "Dust",
    "SA": "Sand",
    "HZ": "Haze",
    "SQ": "Squall",
    "FC": "Funnel Cloud",
    "SS": "Sandstorm",
    "DS": "Duststorm",
}

_OBSCURATION_CODES = {"BR", "HZ", "FU", "DU", "SA", "VA"}


def _decode_metar_ceiling(clouds: list[dict[str, Any]] | None) -> tuple[int | None, str]:
    if not isinstance(clouds, list) or not clouds:
        return (None, "")
    best_base = None
    best_cover = ""
    best_rank = -1
    for layer in clouds:
        if not isinstance(layer, dict):
            continue
        cover = str(layer.get("cover") or "").upper()
        base = number(layer.get("base"))
        rank = _COVER_RANK.get(cover, -1)
        if cover in ("BKN", "OVC", "OVX", "VV"):
            if base is not None and base >= 0:
                base_i = int(base)
                if best_base is None or base_i < best_base:
                    best_base = base_i
                    best_cover = cover
                    best_rank = rank
            elif best_base is None and rank > best_rank:
                best_cover = cover
                best_rank = rank
        elif best_base is None and rank > best_rank:
            best_cover = cover
            best_rank = rank
    return (best_base, best_cover)


def _decode_metar_wx(wx_string: str) -> tuple[str, str] | None:
    """Decode primary phenomenon from a METAR wxString into (label, abbr)."""
    best: tuple[int, str, str] | None = None
    for raw_tok in wx_string.upper().split():
        tok = raw_tok.strip()
        if not tok or tok == "NSW":
            continue
        intensity_label = ""
        intensity_suffix = ""
        if tok.startswith("VC"):
            intensity_label = "Vicinity"
            tok = tok[2:]
            abbr_prefix = "VC"
        else:
            abbr_prefix = ""
            if tok.startswith("-"):
                intensity_label = "Light"
                intensity_suffix = "-"
                tok = tok[1:]
            elif tok.startswith("+"):
                intensity_label = "Heavy"
                intensity_suffix = "+"
                tok = tok[1:]

        desc_code = ""
        if len(tok) >= 2 and tok[:2] in _WX_DESC:
            desc_code = tok[:2]
            tok = tok[2:]

        phenom_code = tok[:2] if len(tok) >= 2 and tok[:2] in _WX_PHENOM else ""
        if not desc_code and not phenom_code:
            continue

        if desc_code == "TS":
            base_label = "Thunderstorm w/ Hail" if phenom_code in ("GR", "GS") else "Thunderstorm"
            priority = 3
        elif desc_code == "SH" and phenom_code:
            base_label = f"{_WX_PHENOM[phenom_code]} Showers"
            priority = 2
        elif desc_code and phenom_code:
            base_label = f"{_WX_DESC[desc_code]} {_WX_PHENOM[phenom_code]}"
            priority = 2 if phenom_code not in _OBSCURATION_CODES else 1
        elif desc_code:
            base_label = _WX_DESC[desc_code]
            priority = 1
        else:
            base_label = _WX_PHENOM[phenom_code]
            priority = 1 if phenom_code == "FG" else (0 if phenom_code in _OBSCURATION_CODES else 2)

        label = f"{intensity_label} {base_label}".strip() if intensity_label else base_label
        abbr = f"{abbr_prefix}{desc_code}{phenom_code}{intensity_suffix}"
        if best is None or priority > best[0]:
            best = (priority, label, abbr)
    return (best[1], best[2]) if best is not None else None


def _reconcile_condition(
    om_wcode: int,
    om_cond: str,
    om_abbr: str,
    metar: dict[str, Any] | None,
) -> tuple[str, str]:
    """Reconcile Open-Meteo condition with live METAR wx_string and sky cover."""
    if not metar:
        return (om_cond, om_abbr)

    wx_str = str(metar.get("wx_string") or "").strip()
    if wx_str:
        decoded = _decode_metar_wx(wx_str)
        if decoded is not None:
            return decoded

    # Keep Open-Meteo precip/fog/storm descriptions when METAR omits wxString
    if om_wcode in _PRECIP_WMO_CODES:
        return (om_cond, om_abbr)

    cover = str(metar.get("cloud_cover") or "").strip().upper()
    if cover in _METAR_SKY_MAP:
        return _METAR_SKY_MAP[cover]

    return (om_cond, om_abbr)


def _parse_vis_sm(raw_vis: Any) -> float | None:
    if raw_vis is None:
        return None
    if isinstance(raw_vis, (int, float)):
        return round(float(raw_vis), 1) if number(raw_vis) is not None else None
    s = str(raw_vis).strip().rstrip("+")
    try:
        return round(float(s), 1) if number(s) is not None else None
    except ValueError:
        return None


def _flight_category(ceiling_ft: int | None, vis_sm: float | None) -> str:
    if (ceiling_ft is not None and ceiling_ft < 500) or (vis_sm is not None and vis_sm < 1.0):
        return "LIFR"
    if (ceiling_ft is not None and ceiling_ft < 1000) or (vis_sm is not None and vis_sm < 3.0):
        return "IFR"
    if (ceiling_ft is not None and ceiling_ft <= 3000) or (vis_sm is not None and vis_sm <= 5.0):
        return "MVFR"
    return "VFR"


def decode_metar_conditions(row: dict[str, Any]) -> dict[str, Any]:
    """Apply the same missing-data rules to map pins and station observations."""
    ceiling, cover = _decode_metar_ceiling(row.get("clouds"))
    vis = _parse_vis_sm(row.get("visib"))
    if vis is not None and vis < 0:
        vis = None
    reported = str(row.get("fltCat") or "").strip().upper()
    sky_known = ceiling is not None or cover in ("CLR", "SKC", "CAVOK", "FEW", "SCT")
    category = reported if reported in ("VFR", "MVFR", "IFR", "LIFR") else "UNK"
    if not reported and sky_known and vis is not None:
        category = _flight_category(ceiling, vis)

    speed = number(row.get("wspd"))
    if speed is not None and speed < 0:
        speed = None
    direction = number(row.get("wdir"))
    if direction is not None and not 0 <= direction <= 360:
        direction = None
    card = compass_dir(direction) if direction is not None else "—"
    if speed == 0:
        card = "CALM"
    elif row.get("wdir") == "VRB":
        card = "VRB"
    return {
        "ceiling_ft": ceiling, "cloud_cover": cover, "visibility_sm": vis, "flight_cat": category,
        "wind_kt": speed, "wind_dir_deg": direction, "wind_dir_card": card,
    }


def _valid_forecast(data: Any) -> bool:
    if not isinstance(data, dict):
        return False
    current = data.get("current") or {}
    if not isinstance(current, dict) or not isinstance(current.get("time", ""), str) or any(
        not isinstance(value, (float, int)) or number(value) is None
        for key, value in current.items() if key != "time" and value is not None
    ):
        return False
    for name in ("hourly", "daily"):
        series = data.get(name) or {}
        if not isinstance(series, dict):
            return False
        for key, items in series.items():
            if not isinstance(items, list):
                return False
            for item in items:
                if item is None and key != "time":
                    continue
                if key in ("time", "sunrise", "sunset"):
                    if not isinstance(item, str):
                        return False
                elif not isinstance(item, (int, float)) or number(item) is None:
                    return False
    return any(current.get(k) is not None for k in (
        "temperature_2m", "pressure_msl", "wind_speed_10m", "weather_code"
    )) or bool((data.get("hourly") or {}).get("time"))


async def fetch_open_meteo(
    lat: float,
    lon: float,
    tz: str = "auto",
    model: str = "best_match",
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    cache_key = f"om:{lat:.3f}:{lon:.3f}:{model}"
    cached = _cache_get(cache_key, 300.0)
    if cached is not None:
        return cached

    params: dict[str, Any] = {
        "latitude": lat,
        "longitude": lon,
        "timezone": tz or "auto",
        "current": ",".join(
            [
                "temperature_2m",
                "relative_humidity_2m",
                "apparent_temperature",
                "dew_point_2m",
                "precipitation",
                "rain",
                "snowfall",
                "weather_code",
                "cloud_cover",
                "pressure_msl",
                "surface_pressure",
                "wind_speed_10m",
                "wind_direction_10m",
                "wind_gusts_10m",
                "is_day",
            ]
        ),
        "hourly": ",".join(
            [
                "temperature_2m",
                "dew_point_2m",
                "relative_humidity_2m",
                "apparent_temperature",
                "precipitation_probability",
                "precipitation",
                "rain",
                "snowfall",
                "weather_code",
                "pressure_msl",
                "cloud_cover",
                "visibility",
                "wind_speed_10m",
                "wind_direction_10m",
                "wind_gusts_10m",
                "uv_index",
            ]
        ),
        "daily": ",".join(
            [
                "weather_code",
                "temperature_2m_max",
                "temperature_2m_min",
                "sunrise",
                "sunset",
                "precipitation_sum",
                "snowfall_sum",
                "precipitation_probability_max",
                "wind_speed_10m_max",
                "wind_gusts_10m_max",
                "wind_direction_10m_dominant",
                "uv_index_max",
            ]
        ),
        "forecast_days": 7,
        "past_hours": 6,
        "forecast_hours": 72,
    }
    if model and model != "best_match":
        params["models"] = model

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=12.0, headers=HEADERS)
    try:
        resp = await client.get("https://api.open-meteo.com/v1/forecast", params=params, timeout=12.0)
        if resp.status_code != 200:
            stale = _cache_get_stale(cache_key)
            if stale is not None:
                return stale
            resp.raise_for_status()
        data = resp.json()
        if not _valid_forecast(data):
            stale = _cache_get_stale(cache_key)
            if stale is not None:
                return stale
            raise ValueError("Invalid Open-Meteo payload")
        return _cache_set(cache_key, data)
    except Exception:
        stale = _cache_get_stale(cache_key)
        if stale is not None:
            return stale
        raise
    finally:
        if close_client:
            await client.aclose()


async def get_point_sager(lat: float, lon: float, model: str, client: httpx.AsyncClient) -> dict:
    """Reuse a station download or fetch just the seven hourly samples for a probe."""
    if lat <= 25:
        return {"forecast": None, "health": status("Sager", supported=False)}
    key = f"om:{lat:.3f}:{lon:.3f}:{model}"
    data = _cache_get(key, 300)
    if data is None:
        key = "sager:" + key
        data = _cache_get(key, 300)
    if data is None:
        params = {
            "latitude": lat, "longitude": lon, "timezone": "GMT",
            "current": "cloud_cover,precipitation,weather_code",
            "hourly": "pressure_msl,wind_direction_10m,wind_speed_10m",
            "past_hours": 6, "forecast_hours": 1,
        }
        if model != "best_match":
            params["models"] = model
        try:
            response = await client.get("https://api.open-meteo.com/v1/forecast", params=params, timeout=10.0)
            response.raise_for_status()
            data = response.json()
            if not _valid_forecast(data):
                raise ValueError("Missing point observations")
        except (httpx.HTTPError, ValueError):
            return {"forecast": None, "health": status("Open-Meteo")}
        _cache_set(key, data)
    return {"forecast": sager_forecast(data, lat), "health": cached_status("Open-Meteo", _CACHE.get(key), 300)}


async def fetch_air_quality(
    lat: float, lon: float, client: httpx.AsyncClient | None = None
) -> dict[str, Any] | None:
    cache_key = f"aqi:{lat:.2f}:{lon:.2f}"
    cached = _cache_get(cache_key, 900.0)
    if cached is not None:
        return cached
    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=8.0, headers=HEADERS)
    try:
        r = await client.get(
            "https://air-quality-api.open-meteo.com/v1/air-quality",
            params={
                "latitude": lat,
                "longitude": lon,
                "current": "us_aqi,pm2_5,pm10,ozone,dust",
            },
            timeout=8.0,
        )
        if r.status_code != 200:
            return _cache_get_stale(cache_key)
        data = r.json()
        cur = (data.get("current") or {}) if isinstance(data, dict) else {}
        out = {
            "us_aqi": cur.get("us_aqi"),
            "pm2_5": cur.get("pm2_5"),
            "pm10": cur.get("pm10"),
            "ozone": cur.get("ozone"),
            "dust": cur.get("dust"),
        }
        out = {k: number(v) for k, v in out.items()}
        if all(v is None for v in out.values()):
            return _cache_get_stale(cache_key)
        return _cache_set(cache_key, out)
    except Exception:
        return _cache_get_stale(cache_key)
    finally:
        if close_client:
            await client.aclose()


async def fetch_metar_taf(
    icao: str | None,
    lat: float,
    lon: float,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any] | None:
    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=8.0, headers=HEADERS)
    cache_key: str | None = None
    try:
        resolved_icao = icao.upper() if icao else None
        if not resolved_icao:
            nearest = await find_nearest_metar_station(lat, lon, client)
            if nearest:
                resolved_icao = nearest["icao"]
        if not resolved_icao:
            return None

        cache_key = f"metar:{resolved_icao}"
        cached = _cache_get(cache_key, 300.0)
        if cached is not None:
            return cached
        stale = _cache_get_stale(cache_key)

        metar_req = client.get(
            "https://aviationweather.gov/api/data/metar",
            params={"ids": resolved_icao, "format": "json"},
            timeout=8.0,
        )
        taf_req = client.get(
            "https://aviationweather.gov/api/data/taf",
            params={"ids": resolved_icao, "format": "json"},
            timeout=8.0,
        )
        metar_resp, taf_resp = await asyncio.gather(metar_req, taf_req, return_exceptions=True)

        metar_row = None
        if isinstance(metar_resp, httpx.Response) and metar_resp.status_code == 200:
            try:
                rows = metar_resp.json()
                if isinstance(rows, list) and rows and isinstance(rows[0], dict):
                    metar_row = rows[0]
            except ValueError:
                metar_row = None

        taf_raw: str | None = None
        taf_ok = False
        if isinstance(taf_resp, httpx.Response) and taf_resp.status_code == 200:
            try:
                trows = taf_resp.json()
                taf_ok = True
                if isinstance(trows, list) and trows and isinstance(trows[0], dict):
                    taf_raw = trows[0].get("rawTAF")
            except ValueError:
                taf_ok = False
        if not taf_ok and isinstance(stale, dict) and stale.get("raw_taf"):
            taf_raw = stale["raw_taf"]

        if not metar_row or not any(metar_row.get(k) is not None for k in (
            "temp", "visib", "rawOb", "wspd", "slp", "altim", "fltCat"
        )):
            return stale
        for key in ("temp", "dewp", "altim", "slp", "wspd", "wgst"):
            metar_row[key] = number(metar_row.get(key))

        if not any(metar_row.get(k) is not None for k in ("temp", "wspd", "slp", "altim")) and not (
            _parse_vis_sm(metar_row.get("visib")) is not None or metar_row.get("rawOb")
            or metar_row.get("fltCat") in ("VFR", "MVFR", "IFR", "LIFR")
        ):
            return stale
        if any(metar_row.get(k) is not None and not isinstance(metar_row[k], str)
               for k in ("rawOb", "wxString", "fltCat", "name", "reportTime", "receiptTime")):
            return stale
        temp_c = metar_row.get("temp")
        dewp_c = metar_row.get("dewp")
        altim_hpa = metar_row.get("altim")
        slp_hpa = metar_row.get("slp")
        baro_hpa = slp_hpa if slp_hpa is not None else altim_hpa
        wgst_kt = metar_row.get("wgst")

        out = {
            "icao": resolved_icao,
            "name": metar_row.get("name") or resolved_icao,
            "lat": metar_row.get("lat"),
            "lon": metar_row.get("lon"),
            "obs_time": metar_row.get("reportTime") or metar_row.get("receiptTime"),
            "raw_metar": metar_row.get("rawOb") or "",
            "raw_taf": taf_raw or "",
            "temp_c": temp_c,
            "temp_f": c_to_f(temp_c) if isinstance(temp_c, (int, float)) else None,
            "dewp_c": dewp_c,
            "dewp_f": c_to_f(dewp_c) if isinstance(dewp_c, (int, float)) else None,
            "baro_hpa": round(float(baro_hpa), 1) if isinstance(baro_hpa, (int, float)) else None,
            "altim_inhg": hpa_to_inhg(float(altim_hpa)) if isinstance(altim_hpa, (int, float)) else None,
            **decode_metar_conditions(metar_row),
            "gust_kt": float(wgst_kt) if isinstance(wgst_kt, (int, float)) else None,
            "clouds": metar_row.get("clouds") or [],
            "wx_string": metar_row.get("wxString") or "",
        }
        return _cache_set(cache_key, out)
    except Exception:
        return _cache_get_stale(cache_key) if cache_key else None
    finally:
        if close_client:
            await client.aclose()


def _nws_point_and_key(lat: float, lon: float) -> tuple[str, str]:
    """Cache alert data and health at exactly the requested point precision."""
    y, x = f"{lat:.4f}", f"{lon:.4f}"
    return f"{y},{x}", f"nws:{y}:{x}"


async def fetch_nws_alerts(
    lat: float, lon: float, client: httpx.AsyncClient | None = None
) -> list[dict[str, Any]]:
    point, cache_key = _nws_point_and_key(lat, lon)
    cached = _cache_get(cache_key, 240.0)
    if cached is not None:
        return cached
    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=8.0, headers=HEADERS)
    try:
        r = await client.get(
            "https://api.weather.gov/alerts/active",
            params={"point": point},
            timeout=8.0,
        )
        if r.status_code != 200:
            raise ValueError("NWS request failed")
        data = r.json()
        feats = data.get("features") if isinstance(data, dict) else None
        if not isinstance(feats, list) or any(
            not isinstance(f, dict) or not isinstance(f.get("properties"), dict)
            or not isinstance(f["properties"].get("event"), str) or not f["properties"]["event"].strip()
            or any(f["properties"].get(k) is not None and not isinstance(f["properties"][k], str)
                   for k in ("headline", "description", "severity", "instruction", "expires", "ends", "onset"))
            for f in feats
        ):
            raise ValueError("Invalid NWS alert collection")
        alerts: list[dict[str, Any]] = []
        for feat in feats:
            if not isinstance(feat, dict):
                continue
            p = feat.get("properties") or {}
            alerts.append(
                {
                    "id": p.get("id") or feat.get("id") or "",
                    "event": p.get("event") or "Weather Advisory",
                    "severity": p.get("severity") or "Moderate",
                    "urgency": p.get("urgency") or "Expected",
                    "certainty": p.get("certainty") or "Likely",
                    "headline": p.get("headline") or p.get("event") or "",
                    "description": p.get("description") or "",
                    "instruction": p.get("instruction") or "",
                    "area": p.get("areaDesc") or "",
                    "onset": p.get("onset"),
                    "expires": p.get("expires") or p.get("ends"),
                    "sender": p.get("senderName") or "NWS",
                    "source": "NWS",
                }
            )
        return _cache_set(cache_key, alerts)
    except Exception:
        stale = _cache_get_stale(cache_key)
        return stale if stale is not None else []
    finally:
        if close_client:
            await client.aclose()


def _derive_model_advisories(hourly: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Fallback advisories for non-US locations derived from Open-Meteo thresholds (OpenX6X00 parity)."""
    out: list[dict[str, Any]] = []
    next24 = hourly[:24]
    if not next24:
        return out
    max_gust_kt = max((h.get("gust_kt") or 0.0) for h in next24)
    total_snow_cm = sum((h.get("snowfall_cm") or 0.0) for h in next24)
    total_rain_mm = sum((h.get("precip_mm") or 0.0) for h in next24)
    has_storm = any((h.get("weather_code") or 0) >= 95 for h in next24)
    if has_storm:
        out.append(
            {
                "id": "model-ts",
                "event": "THUNDERSTORM POTENTIAL",
                "severity": "Moderate",
                "urgency": "Expected",
                "headline": "Convective storm cells in 24h model forecast",
                "description": "Open-Meteo WMO code >= 95 detected within next 24 hours.",
                "instruction": "Monitor lightning and disconnect HF antennas if cells approach.",
                "expires": next24[-1]["time"],
                "sender": "Model Threshold",
                "source": "MODEL",
            }
        )
    if max_gust_kt >= 34.0:
        out.append(
            {
                "id": "model-wind",
                "event": "HIGH WIND WATCH (MODEL)",
                "severity": "Moderate",
                "urgency": "Expected",
                "headline": f"Forecast gusts up to {max_gust_kt:.0f} kt in next 24h",
                "description": f"Peak wind gust {max_gust_kt:.0f} kt detected in forecast window.",
                "instruction": "Secure portable masts and antennas.",
                "expires": next24[-1]["time"],
                "sender": "Model Threshold",
                "source": "MODEL",
            }
        )
    if total_snow_cm >= 5.0:
        out.append(
            {
                "id": "model-snow",
                "event": "WINTER ACCUMULATION NOTICE",
                "severity": "Minor",
                "urgency": "Expected",
                "headline": f"Forecast snowfall {total_snow_cm:.1f} cm in next 24h",
                "description": f"Model forecasts {total_snow_cm:.1f} cm snow over next 24 hours.",
                "instruction": "Expect reduced visibility and icy surfaces.",
                "expires": next24[-1]["time"],
                "sender": "Model Threshold",
                "source": "MODEL",
            }
        )
    if total_rain_mm >= 35.0:
        out.append(
            {
                "id": "model-rain",
                "event": "HEAVY RAINFALL NOTICE",
                "severity": "Minor",
                "urgency": "Expected",
                "headline": f"Forecast rain {total_rain_mm:.1f} mm in next 24h",
                "description": "Heavy cumulative precipitation forecast over the next 24 hours.",
                "instruction": "Watch for localized flooding.",
                "expires": next24[-1]["time"],
                "sender": "Model Threshold",
                "source": "MODEL",
            }
        )
    return out


async def get_station_weather(
    location: dict[str, Any],
    forecast_model: str = "best_match",
    pws_reading: dict[str, Any] | None = None,
    prefer_pws: bool = True,
    client: httpx.AsyncClient | None = None,
    poll_local: Callable[[], Awaitable[dict[str, Any] | None]] | None = None,
) -> dict[str, Any]:
    """Aggregate live Open-Meteo + AviationWeather METAR/TAF + NWS Alerts + AQI + optional PWS."""
    lat = float(location["lat"])
    lon = float(location["lon"])
    icao = location.get("icao")
    tz = location.get("timezone") or "auto"

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=12.0, headers=HEADERS)
    try:
        # A slow sensor must not delay the start of the four public requests.
        om_res, metar_res, alerts_res, aqi_res, *local = await asyncio.gather(
            fetch_open_meteo(lat, lon, tz=tz, model=forecast_model, client=client),
            fetch_metar_taf(icao, lat, lon, client=client),
            fetch_nws_alerts(lat, lon, client=client),
            fetch_air_quality(lat, lon, client=client),
            *([poll_local()] if poll_local else []),
            return_exceptions=True,
        )
    finally:
        if close_client:
            await client.aclose()

    if local:
        pws_reading = local[0] if isinstance(local[0], dict) else None
    om = om_res if isinstance(om_res, dict) else {}
    metar = metar_res if isinstance(metar_res, dict) else None
    alerts = alerts_res if isinstance(alerts_res, list) else []
    aqi = aqi_res if isinstance(aqi_res, dict) else None

    domestic = (location.get("country_code") or "US").upper() == "US"
    _, nws_key = _nws_point_and_key(lat, lon)
    om_entry = _CACHE.get(f"om:{lat:.3f}:{lon:.3f}:{forecast_model}") if om else None
    station = (metar or {}).get("icao")
    health = {
        "model": cached_status("Open-Meteo", om_entry, 300),
        "aviation": cached_status(
            station or "METAR", _CACHE.get(f"metar:{station}") if metar else None, 300,
            observed=parse_utc((metar or {}).get("obs_time")), max_age=5400,
        ),
        "alerts": cached_status("NWS", _CACHE.get(nws_key), 240, supported=domestic),
        "air": cached_status("Air quality", _CACHE.get(f"aqi:{lat:.2f}:{lon:.2f}") if aqi else None, 900),
    }
    if pws_reading:
        origin = "Simulated PWS" if pws_reading.get("source") == "simulation" else "PWS"
        health["pws"] = status(origin, parse_utc(pws_reading.get("received_at")), 600,
                               observed=parse_utc(pws_reading.get("observed_at")), max_age=600)
        if health["pws"]["state"] != "fresh":
            pws_reading = None
    if health["aviation"]["state"] == "stale" and health["model"]["state"] == "fresh":
        metar = None
    if not domestic:
        alerts = []
    now = datetime.now(timezone.utc)
    alerts = [a for a in alerts if (parse_utc(a.get("expires")) or datetime.max.replace(tzinfo=timezone.utc)) > now]
    cur = om.get("current") or {}
    h_raw = om.get("hourly") or {}
    d_raw = om.get("daily") or {}
    h_times: list[str] = h_raw.get("time") or []

    # Locate current hour index in past_hours + forecast_hours series
    cur_time = cur.get("time") or ""
    now_idx = 0
    if cur_time and h_times:
        prefix = cur_time[:13]
        for idx, t in enumerate(h_times):
            if t.startswith(prefix):
                now_idx = idx
                break

    # Compute 3-hour barometric tendency from past hourly MSLP
    press_series = h_raw.get("pressure_msl") or []
    baro_trend_3h = None
    if len(press_series) > now_idx and now_idx >= 3:
        p_now = press_series[now_idx]
        p_3h = press_series[now_idx - 3]
        if isinstance(p_now, (int, float)) and isinstance(p_3h, (int, float)):
            baro_trend_3h = round(float(p_now) - float(p_3h), 1)

    # Build normalized 48-hour hourly forecast from now_idx forward
    hourly: list[dict[str, Any]] = []
    for offset in range(0, min(55, max(0, len(h_times) - now_idx))):
        i = now_idx + offset
        wcode = _arr_get(h_raw.get("weather_code"), i)
        wlabel, wabbr = WMO_CODES.get(wcode, ("Unknown", "UNK"))
        tc = _arr_get(h_raw.get("temperature_2m"), i)
        dc = _arr_get(h_raw.get("dew_point_2m"), i)
        wkmh = _arr_get(h_raw.get("wind_speed_10m"), i)
        gkmh = _arr_get(h_raw.get("wind_gusts_10m"), i)
        wdir = _arr_get(h_raw.get("wind_direction_10m"), i)
        vis_m = _arr_get(h_raw.get("visibility"), i)
        hourly.append(
            {
                "offset_h": offset,
                "time": h_times[i],
                "temp_c": tc,
                "temp_f": c_to_f(tc),
                "dewp_c": dc,
                "dewp_f": c_to_f(dc),
                "humidity": _arr_get(h_raw.get("relative_humidity_2m"), i),
                "precip_prob": _arr_get(h_raw.get("precipitation_probability"), i),
                "precip_mm": _arr_get(h_raw.get("precipitation"), i),
                "snowfall_cm": _arr_get(h_raw.get("snowfall"), i),
                "pressure_hpa": _arr_get(h_raw.get("pressure_msl"), i),
                "cloud_cover": _arr_get(h_raw.get("cloud_cover"), i),
                "visibility_sm": m_to_sm(vis_m),
                "wind_kmh": wkmh,
                "wind_kt": kmh_to_kt(wkmh),
                "gust_kmh": gkmh,
                "gust_kt": kmh_to_kt(gkmh),
                "wind_dir_deg": wdir,
                "wind_dir_card": compass_dir(wdir),
                "uv_index": _arr_get(h_raw.get("uv_index"), i),
                "weather_code": wcode if wcode is not None else -1,
                "condition": wlabel,
                "condition_abbr": wabbr,
            }
        )

    # Build 48H 6-hour forecast grid rows (+06h .. +48h) matching screenshot #1
    grid_48h: list[dict[str, Any]] = []
    for step_h in (6, 12, 18, 24, 30, 36, 42, 48):
        if step_h < len(hourly):
            row = hourly[step_h]
            grid_48h.append(
                {
                    "label": f"+{step_h:02d}h",
                    "time": row["time"],
                    "temp_f": row["temp_f"],
                    "temp_c": row["temp_c"],
                    "wind_dir_card": row["wind_dir_card"],
                    "wind_kt": row["wind_kt"],
                    "wind_kmh": row["wind_kmh"],
                    "precip_prob": row["precip_prob"],
                    "condition_abbr": row["condition_abbr"],
                    "condition": row["condition"],
                }
            )

    # Build 7-day daily outlook
    daily: list[dict[str, Any]] = []
    d_times = d_raw.get("time") or []
    for idx, dt_str in enumerate(d_times):
        wcode = _arr_get(d_raw.get("weather_code"), idx)
        wlabel, wabbr = WMO_CODES.get(wcode, ("Unknown", "UNK"))
        tmax_c = _arr_get(d_raw.get("temperature_2m_max"), idx)
        tmin_c = _arr_get(d_raw.get("temperature_2m_min"), idx)
        wmax = _arr_get(d_raw.get("wind_speed_10m_max"), idx)
        gmax = _arr_get(d_raw.get("wind_gusts_10m_max"), idx)
        wdir = _arr_get(d_raw.get("wind_direction_10m_dominant"), idx)
        daily.append(
            {
                "date": dt_str,
                "weather_code": wcode if wcode is not None else -1,
                "condition": wlabel,
                "condition_abbr": wabbr,
                "temp_max_c": tmax_c,
                "temp_min_c": tmin_c,
                "temp_max_f": c_to_f(tmax_c),
                "temp_min_f": c_to_f(tmin_c),
                "precip_prob_max": _arr_get(d_raw.get("precipitation_probability_max"), idx),
                "precip_sum_mm": _arr_get(d_raw.get("precipitation_sum"), idx),
                "snowfall_sum_cm": _arr_get(d_raw.get("snowfall_sum"), idx),
                "wind_max_kt": kmh_to_kt(wmax),
                "gust_max_kt": kmh_to_kt(gmax),
                "wind_dir_card": compass_dir(wdir),
                "sunrise": _arr_get(d_raw.get("sunrise"), idx, ""),
                "sunset": _arr_get(d_raw.get("sunset"), idx, ""),
                "uv_max": _arr_get(d_raw.get("uv_index_max"), idx),
            }
        )

    # Fuse current telemetry: Local PWS (if active & preferred) > Live METAR > Open-Meteo Model
    om_wcode = cur.get("weather_code") if cur.get("weather_code") is not None else -1
    om_cond, om_abbr = WMO_CODES.get(om_wcode, ("Unknown", "UNK"))
    cur_cond, cur_abbr = _reconcile_condition(om_wcode, om_cond, om_abbr, metar)

    temp_c = cur.get("temperature_2m")
    dewp_c = cur.get("dew_point_2m")
    feels_c = cur.get("apparent_temperature")
    baro_hpa = cur.get("pressure_msl")
    wind_kt = kmh_to_kt(cur.get("wind_speed_10m"))
    gust_kt = kmh_to_kt(cur.get("wind_gusts_10m"))
    wind_dir_deg = cur.get("wind_direction_10m")
    wind_dir_card = compass_dir(wind_dir_deg)
    humidity = cur.get("relative_humidity_2m")
    vis_sm = hourly[0]["visibility_sm"] if hourly else None
    ceiling_ft = None
    cloud_cover_str = f"{cur['cloud_cover']}%" if cur.get("cloud_cover") is not None else "—"
    precip_prob = _arr_get(h_raw.get("precipitation_probability"), now_idx)
    precip_type = "Snow" if (cur.get("snowfall") or 0) > 0 or (hourly and (hourly[0].get("snowfall_cm") or 0) > 0) else "Rain"
    sources: dict[str, str] = {
        "temp": "MODEL",
        "dewp": "MODEL" if dewp_c is not None else "",
        "humidity": "MODEL" if humidity is not None else "",
        "baro": "MODEL",
        "wind": "MODEL",
        "sky": "MODEL",
    }

    if metar:
        if metar.get("temp_c") is not None:
            temp_c = metar["temp_c"]
            sources["temp"] = f"METAR:{metar['icao']}"
        if metar.get("dewp_c") is not None:
            dewp_c = metar["dewp_c"]
            sources["dewp"] = f"METAR:{metar['icao']}"
        if metar.get("baro_hpa") is not None:
            baro_hpa = metar["baro_hpa"]
            sources["baro"] = f"METAR:{metar['icao']}"
        if metar.get("wind_kt") is not None:
            wind_kt = metar["wind_kt"]
            gust_kt = metar.get("gust_kt")
            wind_dir_deg = metar.get("wind_dir_deg")
            wind_dir_card = metar.get("wind_dir_card") or wind_dir_card
            sources["wind"] = f"METAR:{metar['icao']}"
        if metar.get("visibility_sm") is not None:
            vis_sm = metar["visibility_sm"]
        ceiling_ft = metar.get("ceiling_ft")
        cloud_cover_str = metar.get("cloud_cover") or cloud_cover_str
        if _decode_metar_wx(metar.get("wx_string") or "") or (
            om_wcode not in _PRECIP_WMO_CODES and metar.get("cloud_cover") in _METAR_SKY_MAP
        ):
            sources["sky"] = f"METAR:{metar['icao']}"

    if pws_reading and prefer_pws:
        pws_tag = f"PWS:{pws_reading.get('station_name', 'LOCAL')}"
        if pws_reading.get("temp_c") is not None:
            temp_c = pws_reading["temp_c"]
            sources["temp"] = pws_tag
        if pws_reading.get("dewp_c") is not None:
            dewp_c = pws_reading["dewp_c"]
            sources["dewp"] = pws_tag
        if pws_reading.get("humidity") is not None:
            humidity = pws_reading["humidity"]
            sources["humidity"] = pws_tag
        if pws_reading.get("baro_hpa") is not None:
            baro_hpa = pws_reading["baro_hpa"]
            sources["baro"] = pws_tag
        if pws_reading.get("wind_kt") is not None:
            wind_kt = pws_reading["wind_kt"]
            gust_kt = pws_reading.get("gust_kt")
            wind_dir_deg = pws_reading.get("wind_dir_deg")
            wind_dir_card = compass_dir(wind_dir_deg)
            sources["wind"] = pws_tag

        # The model's apparent temperature belongs to a different set of
        # observations. A pressure-only station doesn't change those inputs.
        if any(sources[key] == pws_tag for key in ("temp", "humidity", "dewp", "wind")):
            feels_c = None
    sources["feels"] = "MODEL" if feels_c is not None else ""

    if not domestic and health["model"]["state"] == "fresh":
        alerts = _derive_model_advisories(hourly)

    used = [health["pws"]] if any(sources[k].startswith("PWS:") for k in ("humidity", "dewp")) else []
    for field, value in (("temp", temp_c), ("baro", baro_hpa), ("wind", wind_kt), ("sky", cur.get("weather_code"))):
        if value is None and (field != "sky" or cur_abbr == "UNK"):
            sources[field] = ""
            continue
        key = {"METAR": "aviation", "PWS": "pws"}.get(sources[field].split(":")[0], "model")
        used.append(health[key])
    # Use the oldest contributing refresh. Reading stale data never renews it.
    health["surface"] = min(used, key=lambda h: (h["state"] == "fresh", h["received_at"] or ""),
                            default=status("Surface"))
    health["forecast"] = health["model"] if hourly or daily else status("Forecast")
    if health["model"]["state"] != "fresh":
        baro_trend_3h = None

    # Barometric trend descriptor
    trend_arrow = "→" if baro_trend_3h is not None else ""
    if baro_trend_3h is not None:
        if baro_trend_3h >= 0.8:
            trend_arrow = "▲"
        elif baro_trend_3h <= -0.8:
            trend_arrow = "▼"

    return {
        "health": health,
        "sager": sager_forecast(om, lat) if health["model"]["state"] == "fresh" else None,
        "fetched_at": health["surface"]["received_at"],
        "location": location,
        "timezone": om.get("timezone") or location.get("timezone") or "UTC",
        "utc_offset_seconds": om.get("utc_offset_seconds", 0),
        "model": forecast_model,
        "current": {
            "temp_c": round(float(temp_c), 1) if temp_c is not None else None,
            "temp_f": c_to_f(temp_c),
            "dewp_c": round(float(dewp_c), 1) if dewp_c is not None else None,
            "dewp_f": c_to_f(dewp_c),
            "feels_c": round(float(feels_c), 1) if feels_c is not None else None,
            "feels_f": c_to_f(feels_c),
            "humidity": humidity,
            "baro_hpa": round(float(baro_hpa), 1) if baro_hpa is not None else None,
            "baro_inhg": hpa_to_inhg(baro_hpa),
            "baro_trend_3h": baro_trend_3h,
            "baro_trend_arrow": trend_arrow,
            "wind_dir_deg": wind_dir_deg,
            "wind_dir_card": wind_dir_card,
            "wind_kt": round(float(wind_kt), 1) if wind_kt is not None else None,
            "wind_kmh": round(float(wind_kt) * 1.852, 1) if wind_kt is not None else None,
            "gust_kt": round(float(gust_kt), 1) if gust_kt is not None else None,
            "gust_kmh": round(float(gust_kt) * 1.852, 1) if gust_kt is not None else None,
            "precip_prob": precip_prob,
            "precip_type": precip_type if precip_prob is not None else "—",
            "precip_mm": cur.get("precipitation"),
            "snowfall_cm": cur.get("snowfall"),
            "ceiling_ft": ceiling_ft,
            "cloud_cover": cur.get("cloud_cover"),
            "cloud_cover_str": cloud_cover_str,
            "visibility_sm": vis_sm,
            "visibility_km": round(vis_sm * 1.60934, 1) if vis_sm is not None else None,
            "condition": cur_cond,
            "condition_abbr": cur_abbr,
            "flight_cat": metar["flight_cat"] if metar else "UNK",
            "is_day": bool(cur.get("is_day", 1)),
            "sunrise": daily[0]["sunrise"] if daily else "",
            "sunset": daily[0]["sunset"] if daily else "",
            "sources": sources,
        },
        "metar": metar,
        "pws": pws_reading,
        "aqi": aqi,
        "alerts": alerts,
        "hourly": hourly,
        "grid_48h": grid_48h,
        "daily": daily,
    }
