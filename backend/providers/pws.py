"""Dynamic Personal Weather Station (PWS) ingest: Ecowitt/WS-2902 push, Ambient Cloud, WU, Custom JSON."""
from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

import httpx

from .weather import c_to_f, hpa_to_inhg

# In-memory latest local PWS observation (populated by Ecowitt push or cloud/HTTP poller)
_LATEST_PWS: dict[str, Any] | None = None


def _f_to_c(f: float | None) -> float | None:
    return None if f is None else round((f - 32.0) * 5.0 / 9.0, 2)


def _inhg_to_hpa(inhg: float | None) -> float | None:
    return None if inhg is None else round(inhg * 33.8638866667, 1)


def _mph_to_kt(mph: float | None) -> float | None:
    return None if mph is None else round(mph * 0.868976, 1)


def _dewpoint_c(temp_c: float | None, rh: float | None) -> float | None:
    if temp_c is None or rh is None or rh <= 0:
        return None
    a, b = 17.625, 243.04
    gamma = math.log(max(1.0, min(100.0, rh)) / 100.0) + (a * temp_c) / (b + temp_c)
    return round((b * gamma) / (a - gamma), 1)


def _flt(val: Any) -> float | None:
    if val is None or val == "":
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def ingest_ecowitt_payload(payload: dict[str, Any], station_name: str = "Local WS-2902") -> dict[str, Any]:
    """Parse standard Ecowitt / Ambient WS-2902 Customized Server POST/GET form payload."""
    global _LATEST_PWS
    temp_f = _flt(payload.get("tempf") or payload.get("tempinf"))
    temp_c = _f_to_c(temp_f) if temp_f is not None else _flt(payload.get("tempc"))
    rh = _flt(payload.get("humidity") or payload.get("humidityin"))
    baro_inhg = _flt(payload.get("baromrelin") or payload.get("baromabsin"))
    baro_hpa = _inhg_to_hpa(baro_inhg) if baro_inhg is not None else _flt(payload.get("baromrelhpa"))
    wind_mph = _flt(payload.get("windspeedmph"))
    gust_mph = _flt(payload.get("windgustmph"))
    wind_dir = _flt(payload.get("winddir"))
    rain_rate_in = _flt(payload.get("rainratein"))
    daily_rain_in = _flt(payload.get("dailyrainin"))
    solar_wm2 = _flt(payload.get("solarradiation"))
    uv = _flt(payload.get("uv"))
    dewp_c = _dewpoint_c(temp_c, rh)

    reading = {
        "source": "ecowitt_push",
        "station_name": payload.get("stationtype") or station_name,
        "received_at": datetime.now(timezone.utc).isoformat(),
        "temp_c": temp_c,
        "temp_f": c_to_f(temp_c),
        "dewp_c": dewp_c,
        "dewp_f": c_to_f(dewp_c),
        "humidity": rh,
        "baro_hpa": baro_hpa,
        "baro_inhg": hpa_to_inhg(baro_hpa),
        "wind_kt": _mph_to_kt(wind_mph),
        "gust_kt": _mph_to_kt(gust_mph),
        "wind_dir_deg": wind_dir,
        "rain_rate_mm_hr": round(rain_rate_in * 25.4, 2) if rain_rate_in is not None else None,
        "daily_rain_mm": round(daily_rain_in * 25.4, 2) if daily_rain_in is not None else None,
        "solar_wm2": solar_wm2,
        "uv": uv,
        "indoor_temp_f": _flt(payload.get("tempinf")),
        "indoor_humidity": _flt(payload.get("humidityin")),
    }
    _LATEST_PWS = reading
    return reading


async def poll_pws(pws_cfg: dict[str, Any]) -> dict[str, Any] | None:
    """Return latest PWS reading (either pushed via Ecowitt or polled from Ambient/WU/Custom)."""
    global _LATEST_PWS
    if not pws_cfg.get("enabled"):
        return None

    mode = pws_cfg.get("mode", "ecowitt_push")
    name = pws_cfg.get("station_name") or "Local PWS"

    if mode == "ecowitt_push":
        return _LATEST_PWS

    async with httpx.AsyncClient(timeout=8.0) as client:
        try:
            if mode == "ambient_cloud":
                api_key = pws_cfg.get("ambient_api_key", "").strip()
                app_key = pws_cfg.get("ambient_app_key", "").strip()
                if not api_key or not app_key:
                    return _LATEST_PWS
                r = await client.get(
                    "https://rt.ambientweather.net/v1/devices",
                    params={"apiKey": api_key, "applicationKey": app_key},
                )
                if r.status_code == 200:
                    devs = r.json()
                    if isinstance(devs, list) and devs:
                        mac = pws_cfg.get("ambient_mac", "").strip().upper()
                        chosen = next(
                            (d for d in devs if mac and str(d.get("macAddress", "")).upper() == mac),
                            devs[0],
                        )
                        ld = chosen.get("lastData") or {}
                        reading = ingest_ecowitt_payload(ld, station_name=chosen.get("info", {}).get("name") or name)
                        reading["source"] = "ambient_cloud"
                        return reading

            elif mode == "wu_pws":
                sid = pws_cfg.get("wu_station_id", "").strip()
                akey = pws_cfg.get("wu_api_key", "").strip()
                if not sid or not akey:
                    return _LATEST_PWS
                r = await client.get(
                    "https://api.weather.com/v2/pws/observations/current",
                    params={"stationId": sid, "format": "json", "units": "m", "apiKey": akey},
                )
                if r.status_code == 200:
                    obs = (r.json().get("observations") or [None])[0]
                    if obs:
                        m = obs.get("metric") or {}
                        temp_c = _flt(m.get("temp"))
                        dewp_c = _flt(m.get("dewpt"))
                        baro_hpa = _flt(m.get("pressure"))
                        wkmh = _flt(m.get("windSpeed"))
                        gkmh = _flt(m.get("windGust"))
                        _LATEST_PWS = {
                            "source": "wu_pws",
                            "station_name": sid,
                            "received_at": datetime.now(timezone.utc).isoformat(),
                            "temp_c": temp_c,
                            "temp_f": c_to_f(temp_c),
                            "dewp_c": dewp_c,
                            "dewp_f": c_to_f(dewp_c),
                            "humidity": _flt(obs.get("humidity")),
                            "baro_hpa": baro_hpa,
                            "baro_inhg": hpa_to_inhg(baro_hpa),
                            "wind_kt": round(wkmh * 0.539957, 1) if wkmh is not None else None,
                            "gust_kt": round(gkmh * 0.539957, 1) if gkmh is not None else None,
                            "wind_dir_deg": _flt(obs.get("winddir")),
                            "solar_wm2": _flt(obs.get("solarRadiation")),
                            "uv": _flt(obs.get("uv")),
                        }
                        return _LATEST_PWS

            elif mode == "custom_json":
                url = pws_cfg.get("custom_url", "").strip()
                if not url:
                    return _LATEST_PWS
                r = await client.get(url, headers=pws_cfg.get("custom_headers") or {})
                if r.status_code == 200:
                    d = r.json()
                    if isinstance(d, dict):
                        reading = ingest_ecowitt_payload(d, station_name=name)
                        reading["source"] = "custom_json"
                        return reading
        except Exception:
            return _LATEST_PWS

    return _LATEST_PWS


def get_latest_pws() -> dict[str, Any] | None:
    return _LATEST_PWS


def clear_latest_pws() -> None:
    global _LATEST_PWS
    _LATEST_PWS = None
