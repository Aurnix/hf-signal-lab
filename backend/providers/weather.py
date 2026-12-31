"""Live weather provider: Open-Meteo Forecast & AQI + NOAA METAR/TAF + NWS Alerts."""
from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from .geocoding import find_nearest_metar_station

HEADERS = {"User-Agent": "HF-AI-Signal-Lab/1.0 (contact: kb3fkj@gmail.com)"}

# Simple in-memory TTL cache keyed by (kind, key)
_CACHE: dict[str, tuple[float, Any]] = {}


def _cache_get(key: str, ttl_s: float) -> Any | None:
    entry = _CACHE.get(key)
    if entry and (time.monotonic() - entry[0]) < ttl_s:
        return entry[1]
    return None


def _cache_set(key: str, value: Any) -> Any:
    _CACHE[key] = (time.monotonic(), value)
    return value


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


def _decode_metar_ceiling(clouds: list[dict[str, Any]] | None) -> tuple[int | None, str]:
    if not clouds:
        return (None, "CLR")
    best_base = None
    best_cover = "CLR"
    for layer in clouds:
        cover = str(layer.get("cover") or "").upper()
        base = layer.get("base")
        if cover in ("BKN", "OVC", "OVX", "VV"):
            if base is not None and (best_base is None or int(base) < best_base):
                best_base = int(base)
                best_cover = cover
        elif best_base is None and cover in ("SCT", "FEW"):
            best_cover = cover
    return (best_base, best_cover)


def _parse_vis_sm(raw_vis: Any) -> float | None:
    if raw_vis is None:
        return None
    if isinstance(raw_vis, (int, float)):
        return round(float(raw_vis), 1)
    s = str(raw_vis).strip().rstrip("+")
    try:
        return round(float(s), 1)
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
        resp = await client.get("https://api.open-meteo.com/v1/forecast", params=params)
        resp.raise_for_status()
        data = resp.json()
        return _cache_set(cache_key, data)
    finally:
        if close_client:
            await client.aclose()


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
        )
        if r.status_code != 200:
            return None
        cur = r.json().get("current") or {}
        out = {
            "us_aqi": cur.get("us_aqi"),
            "pm2_5": cur.get("pm2_5"),
            "pm10": cur.get("pm10"),
            "ozone": cur.get("ozone"),
            "dust": cur.get("dust"),
        }
        return _cache_set(cache_key, out)
    except Exception:
        return None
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

        metar_req = client.get(
            "https://aviationweather.gov/api/data/metar",
            params={"ids": resolved_icao, "format": "json"},
        )
        taf_req = client.get(
            "https://aviationweather.gov/api/data/taf",
            params={"ids": resolved_icao, "format": "json"},
        )
        metar_resp, taf_resp = await asyncio.gather(metar_req, taf_req, return_exceptions=True)

        metar_row = None
        if isinstance(metar_resp, httpx.Response) and metar_resp.status_code == 200:
            rows = metar_resp.json()
            if isinstance(rows, list) and rows:
                metar_row = rows[0]

        taf_raw = None
        if isinstance(taf_resp, httpx.Response) and taf_resp.status_code == 200:
            trows = taf_resp.json()
            if isinstance(trows, list) and trows:
                taf_raw = trows[0].get("rawTAF")

        if not metar_row:
            return None

        ceil_ft, cover = _decode_metar_ceiling(metar_row.get("clouds"))
        vis_sm = _parse_vis_sm(metar_row.get("visib"))
        flt_cat = metar_row.get("fltCat") or _flight_category(ceil_ft, vis_sm)
        temp_c = metar_row.get("temp")
        dewp_c = metar_row.get("dewp")
        altim_hpa = metar_row.get("altim")
        slp_hpa = metar_row.get("slp")
        baro_hpa = slp_hpa if slp_hpa is not None else altim_hpa
        wspd_kt = metar_row.get("wspd")
        wgst_kt = metar_row.get("wgst")
        wdir = metar_row.get("wdir")
        wdir_num = float(wdir) if isinstance(wdir, (int, float)) else None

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
            "wind_dir_deg": wdir_num,
            "wind_dir_card": compass_dir(wdir_num) if wdir_num is not None else (str(wdir) if wdir else "CALM"),
            "wind_kt": float(wspd_kt) if isinstance(wspd_kt, (int, float)) else 0.0,
            "gust_kt": float(wgst_kt) if isinstance(wgst_kt, (int, float)) else None,
            "ceiling_ft": ceil_ft,
            "cloud_cover": cover,
            "clouds": metar_row.get("clouds") or [],
            "visibility_sm": vis_sm,
            "flight_cat": flt_cat,
            "wx_string": metar_row.get("wxString") or "",
        }
        return _cache_set(cache_key, out)
    except Exception:
        return None
    finally:
        if close_client:
            await client.aclose()


async def fetch_nws_alerts(
    lat: float, lon: float, client: httpx.AsyncClient | None = None
) -> list[dict[str, Any]]:
    cache_key = f"nws:{lat:.2f}:{lon:.2f}"
    cached = _cache_get(cache_key, 240.0)
    if cached is not None:
        return cached
    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=8.0, headers=HEADERS)
    try:
        r = await client.get(
            "https://api.weather.gov/alerts/active",
            params={"point": f"{lat:.4f},{lon:.4f}"},
        )
        if r.status_code != 200:
            return _cache_set(cache_key, [])
        feats = r.json().get("features") or []
        alerts: list[dict[str, Any]] = []
        for feat in feats:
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
        return []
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
) -> dict[str, Any]:
    """Aggregate live Open-Meteo + AviationWeather METAR/TAF + NWS Alerts + AQI + optional PWS."""
    lat = float(location["lat"])
    lon = float(location["lon"])
    icao = location.get("icao")
    tz = location.get("timezone") or "auto"

    async with httpx.AsyncClient(timeout=12.0, headers=HEADERS) as client:
        om_res, metar_res, alerts_res, aqi_res = await asyncio.gather(
            fetch_open_meteo(lat, lon, tz=tz, model=forecast_model, client=client),
            fetch_metar_taf(icao, lat, lon, client=client),
            fetch_nws_alerts(lat, lon, client=client),
            fetch_air_quality(lat, lon, client=client),
            return_exceptions=True,
        )

    om = om_res if isinstance(om_res, dict) else {}
    metar = metar_res if isinstance(metar_res, dict) else None
    alerts = alerts_res if isinstance(alerts_res, list) else []
    aqi = aqi_res if isinstance(aqi_res, dict) else None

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
        wcode = int((h_raw.get("weather_code") or [0])[i] or 0)
        wlabel, wabbr = WMO_CODES.get(wcode, ("Clear", "CLR"))
        tc = (h_raw.get("temperature_2m") or [None])[i]
        dc = (h_raw.get("dew_point_2m") or [None])[i]
        wkmh = (h_raw.get("wind_speed_10m") or [0])[i]
        gkmh = (h_raw.get("wind_gusts_10m") or [0])[i]
        wdir = (h_raw.get("wind_direction_10m") or [0])[i]
        vis_m = (h_raw.get("visibility") or [None])[i]
        hourly.append(
            {
                "offset_h": offset,
                "time": h_times[i],
                "temp_c": tc,
                "temp_f": c_to_f(tc),
                "dewp_c": dc,
                "dewp_f": c_to_f(dc),
                "humidity": (h_raw.get("relative_humidity_2m") or [None])[i],
                "precip_prob": (h_raw.get("precipitation_probability") or [0])[i] or 0,
                "precip_mm": (h_raw.get("precipitation") or [0])[i] or 0.0,
                "snowfall_cm": (h_raw.get("snowfall") or [0])[i] or 0.0,
                "pressure_hpa": (h_raw.get("pressure_msl") or [None])[i],
                "cloud_cover": (h_raw.get("cloud_cover") or [0])[i] or 0,
                "visibility_sm": m_to_sm(vis_m),
                "wind_kmh": wkmh,
                "wind_kt": kmh_to_kt(wkmh),
                "gust_kmh": gkmh,
                "gust_kt": kmh_to_kt(gkmh),
                "wind_dir_deg": wdir,
                "wind_dir_card": compass_dir(wdir),
                "uv_index": (h_raw.get("uv_index") or [0])[i] or 0.0,
                "weather_code": wcode,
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
        wcode = int((d_raw.get("weather_code") or [0])[idx] or 0)
        wlabel, wabbr = WMO_CODES.get(wcode, ("Clear", "CLR"))
        tmax_c = (d_raw.get("temperature_2m_max") or [None])[idx]
        tmin_c = (d_raw.get("temperature_2m_min") or [None])[idx]
        wmax = (d_raw.get("wind_speed_10m_max") or [0])[idx]
        gmax = (d_raw.get("wind_gusts_10m_max") or [0])[idx]
        wdir = (d_raw.get("wind_direction_10m_dominant") or [0])[idx]
        daily.append(
            {
                "date": dt_str,
                "weather_code": wcode,
                "condition": wlabel,
                "condition_abbr": wabbr,
                "temp_max_c": tmax_c,
                "temp_min_c": tmin_c,
                "temp_max_f": c_to_f(tmax_c),
                "temp_min_f": c_to_f(tmin_c),
                "precip_prob_max": (d_raw.get("precipitation_probability_max") or [0])[idx] or 0,
                "precip_sum_mm": (d_raw.get("precipitation_sum") or [0])[idx] or 0.0,
                "snowfall_sum_cm": (d_raw.get("snowfall_sum") or [0])[idx] or 0.0,
                "wind_max_kt": kmh_to_kt(wmax),
                "gust_max_kt": kmh_to_kt(gmax),
                "wind_dir_card": compass_dir(wdir),
                "sunrise": (d_raw.get("sunrise") or [""])[idx],
                "sunset": (d_raw.get("sunset") or [""])[idx],
                "uv_max": (d_raw.get("uv_index_max") or [0])[idx] or 0.0,
            }
        )

    # Fuse current telemetry: Local PWS (if active & preferred) > Live METAR > Open-Meteo Model
    om_wcode = int(cur.get("weather_code") or 0)
    om_cond, om_abbr = WMO_CODES.get(om_wcode, ("Clear", "CLR"))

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
    cloud_cover_str = f"{cur.get('cloud_cover', 0)}%"
    precip_prob = hourly[0]["precip_prob"] if hourly else 0
    precip_type = "Snow" if (cur.get("snowfall") or 0) > 0 or (hourly and (hourly[0].get("snowfall_cm") or 0) > 0) else "Rain"
    sources: dict[str, str] = {
        "temp": "MODEL",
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
        if metar.get("baro_hpa") is not None:
            baro_hpa = metar["baro_hpa"]
            sources["baro"] = f"METAR:{metar['icao']}"
        if metar.get("wind_kt") is not None:
            wind_kt = metar["wind_kt"]
            gust_kt = metar.get("gust_kt") or gust_kt
            wind_dir_deg = metar.get("wind_dir_deg") if metar.get("wind_dir_deg") is not None else wind_dir_deg
            wind_dir_card = metar.get("wind_dir_card") or wind_dir_card
            sources["wind"] = f"METAR:{metar['icao']}"
        if metar.get("visibility_sm") is not None:
            vis_sm = metar["visibility_sm"]
        ceiling_ft = metar.get("ceiling_ft")
        cloud_cover_str = metar.get("cloud_cover") or cloud_cover_str
        sources["sky"] = f"METAR:{metar['icao']}"

    if pws_reading and prefer_pws:
        pws_tag = f"PWS:{pws_reading.get('station_name', 'LOCAL')}"
        if pws_reading.get("temp_c") is not None:
            temp_c = pws_reading["temp_c"]
            sources["temp"] = pws_tag
        if pws_reading.get("dewp_c") is not None:
            dewp_c = pws_reading["dewp_c"]
        if pws_reading.get("humidity") is not None:
            humidity = pws_reading["humidity"]
        if pws_reading.get("baro_hpa") is not None:
            baro_hpa = pws_reading["baro_hpa"]
            sources["baro"] = pws_tag
        if pws_reading.get("wind_kt") is not None:
            wind_kt = pws_reading["wind_kt"]
            gust_kt = pws_reading.get("gust_kt")
            wind_dir_deg = pws_reading.get("wind_dir_deg")
            wind_dir_card = compass_dir(wind_dir_deg)
            sources["wind"] = pws_tag

    if not alerts and location.get("country_code", "US") != "US":
        alerts = _derive_model_advisories(hourly)

    # Barometric trend descriptor
    trend_arrow = "→"
    if baro_trend_3h is not None:
        if baro_trend_3h >= 0.8:
            trend_arrow = "▲"
        elif baro_trend_3h <= -0.8:
            trend_arrow = "▼"

    return {
        "fetched_at": datetime.now(timezone.utc).isoformat(),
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
            "wind_kt": round(float(wind_kt), 1) if wind_kt is not None else 0.0,
            "wind_kmh": round(float(wind_kt) * 1.852, 1) if wind_kt is not None else 0.0,
            "gust_kt": round(float(gust_kt), 1) if gust_kt is not None else None,
            "gust_kmh": round(float(gust_kt) * 1.852, 1) if gust_kt is not None else None,
            "precip_prob": precip_prob,
            "precip_type": precip_type,
            "precip_mm": cur.get("precipitation", 0.0),
            "snowfall_cm": cur.get("snowfall", 0.0),
            "ceiling_ft": ceiling_ft,
            "cloud_cover": cur.get("cloud_cover", 0),
            "cloud_cover_str": cloud_cover_str,
            "visibility_sm": vis_sm,
            "visibility_km": round(vis_sm * 1.60934, 1) if vis_sm is not None else None,
            "condition": om_cond,
            "condition_abbr": om_abbr,
            "flight_cat": metar["flight_cat"] if metar else _flight_category(ceiling_ft, vis_sm),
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
