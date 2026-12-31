"""Dynamic Personal Weather Station (PWS) ingest: Ecowitt/WS-2902 push, Ambient Cloud, WU, Custom JSON."""
from __future__ import annotations

from collections import deque
import math
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from .health import parse_utc
from .weather import c_to_f, hpa_to_inhg

# In-memory latest local PWS observation (populated by Ecowitt push or cloud/HTTP poller)
_LATEST_PWS: dict[str, Any] | None = None
_LAST_POLL_TS: float = 0.0
_LAST_POLL_KEY: tuple[str, str] | None = None
_LOCAL_REVISION = 0

# Keep only a minute and count, never upload bodies, credentials or historical
# sensor values. One active device, one process, at most 60 occupied minutes.
_ARRIVALS: deque[tuple[int, int]] = deque(maxlen=60)
_HISTORY_KEY: tuple[str, str, str] | None = None
_FIRST_MINUTE: int | None = None


def _record(reading: dict[str, Any], device: str = "") -> None:
    global _FIRST_MINUTE, _HISTORY_KEY
    minute = int(datetime.fromisoformat(reading["received_at"]).timestamp() // 60)
    key = (reading["source"], device, reading["station_name"])
    if key != _HISTORY_KEY or not _ARRIVALS or minute < _ARRIVALS[-1][0]:
        _HISTORY_KEY = key
        _FIRST_MINUTE = minute
        _ARRIVALS.clear()
    count = _ARRIVALS.pop()[1] if _ARRIVALS and _ARRIVALS[-1][0] == minute else 0
    _ARRIVALS.append((minute, count + 1))


def _poll_key(cfg: dict[str, Any]) -> tuple[str, str] | None:
    mode = str(cfg.get("mode") or "")
    field = {"ambient_cloud": "ambient_mac", "wu_pws": "wu_station_id", "custom_json": "custom_url"}.get(mode)
    if not field:
        return None
    target = str(cfg.get(field) or "").strip()
    return mode, target if mode == "custom_json" else target.upper()


def station_health(cfg: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
    """Read Home's last matching receipt even if too old for weather fusion."""
    now = now or datetime.now(timezone.utc)
    end = int(now.timestamp() // 60)
    mode = cfg.get("mode") or "ecowitt_push"
    reading = _LATEST_PWS
    if reading:
        if mode == "ecowitt_push":
            if reading["source"] not in ("ecowitt_push", "simulation"):
                reading = None
        elif reading["source"] != mode or _LAST_POLL_KEY != _poll_key(cfg):
            reading = None
    counts = dict(_ARRIVALS)
    bins = [
        counts.get(m, 0) if reading and _FIRST_MINUTE is not None and m >= _FIRST_MINUTE else None
        for m in range(end - 59, end + 1)
    ]
    return {
        "mode": mode, "enabled": bool(cfg.get("enabled")),
        "preferred": bool(cfg.get("prefer_local_surface", True)),
        "reading": reading, "as_of": now.isoformat(), "arrivals": bins,
    }


def _observed_at(data: dict[str, Any]) -> str | None:
    # Epoch milliseconds (Ambient), seconds (WU), explicit UTC dates (Ecowitt).
    for key in ("obsTimeUtc", "dateutc", "epoch", "date"):
        value = data.get(key)
        if value is None:
            continue
        try:
            epoch = _flt(value)
            if epoch is not None:
                stamp = datetime.fromtimestamp(epoch / 1000 if epoch >= 1e11 else epoch, timezone.utc)
            elif key == "dateutc":
                stamp = datetime.fromisoformat(str(value))
                if not stamp.tzinfo:
                    stamp = stamp.replace(tzinfo=timezone.utc)
            else:
                stamp = parse_utc(value)
            if stamp and 1970 <= stamp.year < 9999:
                return stamp.astimezone(timezone.utc).isoformat()
        except (TypeError, ValueError, OverflowError, OSError):
            continue
    return None


def _battery(data: dict[str, Any]) -> dict[str, float]:
    # Binary flags differ by gateway and model. Keep the received code rather
    # than inferring voltage, charge or a good/low indication from its polarity.
    result = {}
    for key in ("battery_v", "battery_pct", "battout", "wh65batt", "wh80batt", "wh90batt"):
        value = _flt(data.get(key))
        if value is None or not (0 <= value <= 100):
            continue
        result[key] = value
    return result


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
    denom = b + temp_c
    if denom == 0:
        return None
    gamma = math.log(max(1.0, min(100.0, rh)) / 100.0) + (a * temp_c) / denom
    if (a - gamma) == 0:
        return None
    return round((b * gamma) / (a - gamma), 1)


def _flt(val: Any) -> float | None:
    if val is None or val == "" or isinstance(val, bool):
        return None
    try:
        out = float(val)
    except (TypeError, ValueError, OverflowError):
        return None
    return out if math.isfinite(out) else None


def _first_flt(payload: dict[str, Any], *keys: str) -> float | None:
    for key in keys:
        val = _flt(payload.get(key))
        if val is not None:
            return val
    return None


def ingest_ecowitt_payload(
    payload: dict[str, Any], station_name: str = "Local WS-2902", *, simulated: bool = False,
) -> dict[str, Any]:
    """Publish a local push. A real push replaces any simulator reading."""
    global _LATEST_PWS, _LOCAL_REVISION
    _LATEST_PWS = _parse_ecowitt(payload, station_name, "simulation" if simulated else "ecowitt_push")
    _record(_LATEST_PWS)
    _LOCAL_REVISION += 1
    return _LATEST_PWS


def _parse_ecowitt(payload: dict[str, Any], station_name: str, source: str) -> dict[str, Any]:
    # The console's indoor sensors must never fill missing outdoor fields.
    temp_f = _flt(payload.get("tempf"))
    temp_c = _f_to_c(temp_f) if temp_f is not None else _flt(payload.get("tempc"))
    rh = _flt(payload.get("humidity"))
    baro_inhg = _first_flt(payload, "baromrelin", "baromabsin")
    baro_hpa = _inhg_to_hpa(baro_inhg) if baro_inhg is not None else _flt(payload.get("baromrelhpa"))
    wind_mph = _flt(payload.get("windspeedmph"))
    gust_mph = _flt(payload.get("windgustmph"))
    wind_dir = _flt(payload.get("winddir"))
    rain_rate_in = _flt(payload.get("rainratein"))
    daily_rain_in = _flt(payload.get("dailyrainin"))
    solar_wm2 = _flt(payload.get("solarradiation"))
    uv = _flt(payload.get("uv"))
    dewp_c = _dewpoint_c(temp_c, rh)
    st_raw = payload.get("stationtype")
    resolved_name = str(st_raw) if isinstance(st_raw, str) and st_raw.strip() else station_name

    return {
        "source": source,
        "station_name": resolved_name,
        "received_at": datetime.now(timezone.utc).isoformat(),
        "observed_at": _observed_at(payload),
        "battery": _battery(payload),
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


async def poll_pws(
    pws_cfg: dict[str, Any],
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any] | None:
    """Return latest PWS reading (either pushed via Ecowitt or polled from Ambient/WU/Custom)."""
    if not pws_cfg.get("enabled"):
        return None

    mode = str(pws_cfg.get("mode") or "ecowitt_push")
    name = str(pws_cfg.get("station_name") or "Local PWS")

    if mode == "ecowitt_push":
        if _LATEST_PWS and _LATEST_PWS.get("source") in ("ecowitt_push", "simulation"):
            return _LATEST_PWS
        return None

    # Respect configured poll interval when polling cloud/custom endpoints
    poll_key = _poll_key(pws_cfg)
    if poll_key is None:
        return None
    _, target = poll_key
    revision = _LOCAL_REVISION

    # Both the fast path and error fallback must belong to this exact station.
    def cached() -> dict[str, Any] | None:
        if _LAST_POLL_KEY == poll_key and _LATEST_PWS and _LATEST_PWS.get("source") == mode:
            return _LATEST_PWS
        return None

    def publish(reading: dict[str, Any], device: str = target) -> dict[str, Any] | None:
        global _LATEST_PWS, _LAST_POLL_TS, _LAST_POLL_KEY
        # A delayed poll must not undo a local push, simulation or clear.
        if revision != _LOCAL_REVISION:
            return None
        _LATEST_PWS = reading
        _LAST_POLL_TS = time.monotonic()
        _LAST_POLL_KEY = poll_key
        _record(reading, device)
        return reading

    poll_interval_s = max(5.0, float(_flt(pws_cfg.get("poll_interval_s")) or 60.0))
    previous = cached()
    if previous is not None and (time.monotonic() - _LAST_POLL_TS) < poll_interval_s:
        return previous

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=8.0)
    try:
        if mode == "ambient_cloud":
            api_key = (pws_cfg.get("ambient_api_key") or "").strip()
            app_key = (pws_cfg.get("ambient_app_key") or "").strip()
            if not api_key or not app_key:
                return cached()
            r = await client.get(
                "https://rt.ambientweather.net/v1/devices",
                params={"apiKey": api_key, "applicationKey": app_key},
                timeout=8.0,
            )
            if r.status_code == 200:
                devs = r.json()
                if isinstance(devs, list) and devs:
                    chosen = next(
                        (
                            d
                            for d in devs
                            if isinstance(d, dict) and (
                                not target or str(d.get("macAddress", "")).strip().upper() == target
                            )
                        ),
                        None,
                    )
                    if chosen and isinstance(chosen.get("lastData"), dict):
                        info = chosen.get("info") if isinstance(chosen.get("info"), dict) else {}
                        return publish(_parse_ecowitt(chosen["lastData"], info.get("name") or name, mode),
                                       str(chosen.get("macAddress") or target).strip().upper())

        elif mode == "wu_pws":
            sid = (pws_cfg.get("wu_station_id") or "").strip()
            akey = (pws_cfg.get("wu_api_key") or "").strip()
            if not sid or not akey:
                return cached()
            r = await client.get(
                "https://api.weather.com/v2/pws/observations/current",
                params={"stationId": sid, "format": "json", "units": "m", "apiKey": akey},
                timeout=8.0,
            )
            if r.status_code == 200:
                data = r.json()
                obs_list = data.get("observations") if isinstance(data, dict) else None
                obs = obs_list[0] if isinstance(obs_list, list) and obs_list and isinstance(obs_list[0], dict) else None
                if obs and str(obs.get("stationID", sid)).strip().upper() == target:
                    m = obs.get("metric") if isinstance(obs.get("metric"), dict) else {}
                    temp_c = _flt(m.get("temp"))
                    dewp_c = _flt(m.get("dewpt"))
                    baro_hpa = _flt(m.get("pressure"))
                    wkmh = _flt(m.get("windSpeed"))
                    gkmh = _flt(m.get("windGust"))
                    return publish({
                        "source": "wu_pws",
                        "station_name": sid,
                        "received_at": datetime.now(timezone.utc).isoformat(),
                        "observed_at": _observed_at(obs),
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
                    })

        elif mode == "custom_json":
            url = (pws_cfg.get("custom_url") or "").strip()
            if not url:
                return None
            raw_headers = pws_cfg.get("custom_headers")
            req_headers = (
                {str(k): str(v) for k, v in raw_headers.items()}
                if isinstance(raw_headers, dict)
                else {}
            )
            r = await client.get(url, headers=req_headers, timeout=8.0)
            if r.status_code == 200:
                d = r.json()
                if isinstance(d, dict):
                    return publish(_parse_ecowitt(d, name, mode))
    except Exception:
        return cached()
    finally:
        if close_client:
            await client.aclose()

    return cached()


def get_latest_pws() -> dict[str, Any] | None:
    return _LATEST_PWS


def clear_latest_pws() -> None:
    global _LATEST_PWS, _LAST_POLL_TS, _LAST_POLL_KEY, _LOCAL_REVISION
    global _FIRST_MINUTE, _HISTORY_KEY
    _ARRIVALS.clear()
    _FIRST_MINUTE = None
    _HISTORY_KEY = None
    _LOCAL_REVISION += 1
    _LATEST_PWS = None
    _LAST_POLL_TS = 0.0
    _LAST_POLL_KEY = None
