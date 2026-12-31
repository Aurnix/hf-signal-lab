"""On-demand observation history. Kept separate from all forecast and packet data."""
from __future__ import annotations

from collections import OrderedDict
import time
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
import httpx

from .health import number, parse_utc

router = APIRouter(prefix="/api/history")
_recent: OrderedDict[str, tuple[float, dict]] = OrderedDict()
_hour = 3600


def observations(rows: list, stations: set[str], now: int) -> list[dict]:
    """Prefer actual observation time over hourly report time. Never use receipt time."""
    out: dict[tuple[str, int], dict] = {}
    for row in rows[:400]:
        if not isinstance(row, dict):
            continue
        code = row.get("icaoId")
        if not isinstance(code, str) or code not in stations:
            continue
        lat, lon = number(row.get("lat")), number(row.get("lon"))
        if lat is None or lon is None or abs(lat) > 90 or abs(lon) > 180:
            continue
        stamp = number(row.get("obsTime"))
        if stamp is None:
            dt = parse_utc(row.get("obsTime")) or parse_utc(row.get("reportTime"))
            if dt is None:
                continue
            stamp = dt.timestamp()
        if not now - 25 * _hour <= stamp <= now:
            continue
        temp, wind, pressure = (number(row.get(k)) for k in ("temp", "wspd", "slp"))
        if temp is not None and not -100 <= temp <= 70:
            temp = None
        if wind is not None and not 0 <= wind <= 300:
            wind = None
        if pressure is not None and not 800 <= pressure <= 1100:
            pressure = None
        if temp is wind is pressure is None:
            continue
        key = (code, int(stamp))
        out[key] = dict(icao=code, time=int(stamp), lat=lat, lon=lon, temp_c=temp,
                        wind_kt=wind, slp_hpa=pressure)
    return sorted(out.values(), key=lambda item: item["time"])


@router.get("/metar")
async def metar_history(
    request: Request,
    ids: str = Query(pattern=r"^[A-Z0-9]{4}(,[A-Z0-9]{4}){0,4}$"),
) -> dict[str, Any]:
    # One bounded request for the last 24 complete UTC hours. Keep the same
    # coverage on repeated opens and don't requery the provider while scrubbing.
    stations = set(ids.split(","))
    key = ",".join(sorted(stations))
    cached = _recent.get(key)
    if cached and time.monotonic() - cached[0] < 300:
        return cached[1]
    try:
        response = await request.app.state.http_client.get(
            "https://aviationweather.gov/api/data/metar",
            params={"ids": key, "format": "json", "hours": 25},
            timeout=10.0,
        )
        response.raise_for_status()
        rows = [] if response.status_code == 204 else response.json()
        if not isinstance(rows, list):
            raise ValueError("Unexpected METAR history response")
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(503, "AviationWeather history unavailable.") from exc
    now = int(time.time())
    result = dict(fetched_at=now, reports=observations(rows, stations, now))
    _recent[key] = (time.monotonic(), result)
    _recent.move_to_end(key)
    while len(_recent) > 16:
        _recent.popitem(last=False)
    return result
