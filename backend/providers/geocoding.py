"""Universal location lookup: city names, Maidenhead grids, ICAO codes, and lat/lon."""
from __future__ import annotations

from collections import OrderedDict
import re
import time
from typing import Any

import httpx

from .maidenhead import MAIDENHEAD_RE, haversine_km, latlon_to_maidenhead, maidenhead_to_latlon

LATLON_RE = re.compile(
    r"^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]+\s*(-?\d+(?:\.\d+)?)\s*$"
)
ICAO_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]{3}$")

HEADERS = {"User-Agent": "HF-AI-Signal-Lab/1.0 (https://github.com/Aurnix)"}

_CACHE_MAX_ENTRIES = 64
_CACHE: OrderedDict[str, tuple[float, Any]] = OrderedDict()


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
    _CACHE[key] = (time.monotonic(), value)
    _CACHE.move_to_end(key)
    while len(_CACHE) > _CACHE_MAX_ENTRIES:
        _CACHE.popitem(last=False)
    return value


async def find_nearest_metar_station(
    lat: float, lon: float, client: httpx.AsyncClient | None = None
) -> dict[str, Any] | None:
    """Find the nearest reporting METAR station to (lat, lon) via AviationWeather.gov."""
    cache_key = f"near:{round(lat, 2)}:{round(lon, 2)}"
    cached = _cache_get(cache_key, 1800.0)
    if cached is not None:
        return cached

    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=8.0, headers=HEADERS)
    try:
        for delta in (0.9, 2.2, 4.5):
            la0 = max(-85.0, min(85.0, lat - delta))
            la1 = max(-85.0, min(85.0, lat + delta))
            lo0 = max(-179.9, min(179.9, lon - delta))
            lo1 = max(-179.9, min(179.9, lon + delta))
            if la1 <= la0 or lo1 <= lo0:
                continue
            bbox = f"{la0:.3f},{lo0:.3f},{la1:.3f},{lo1:.3f}"
            resp = await client.get(
                "https://aviationweather.gov/api/data/metar",
                params={"bbox": bbox, "format": "json"},
                timeout=8.0,
            )
            if resp.status_code != 200:
                continue
            try:
                rows = resp.json()
            except ValueError:
                continue
            if not isinstance(rows, list) or not rows:
                continue
            best = None
            best_d = 1e9
            for row in rows:
                if not isinstance(row, dict):
                    continue
                slat = row.get("lat")
                slon = row.get("lon")
                icao = row.get("icaoId")
                if slat is None or slon is None or not icao:
                    continue
                try:
                    slat_f, slon_f = float(slat), float(slon)
                except (TypeError, ValueError):
                    continue
                d = haversine_km(lat, lon, slat_f, slon_f)
                if d < best_d:
                    best_d = d
                    best = {
                        "icao": str(icao).upper(),
                        "name": row.get("name") or str(icao).upper(),
                        "lat": slat_f,
                        "lon": slon_f,
                        "distance_km": round(d, 1),
                    }
            if best:
                return _cache_set(cache_key, best)
    except Exception:
        return _cache_get_stale(cache_key)
    finally:
        if close_client:
            await client.aclose()
    return _cache_get_stale(cache_key)


async def search_locations(
    query: str, client: httpx.AsyncClient | None = None
) -> list[dict[str, Any]]:
    """Resolve city, Maidenhead grid square, ICAO station, or lat/lon into candidate locations."""
    q = query.strip()
    if not q:
        return []

    cache_key = f"search:{q.lower()}"
    cached = _cache_get(cache_key, 300.0)
    if cached is not None:
        return cached

    results: list[dict[str, Any]] = []
    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=8.0, headers=HEADERS)
    try:
        # 1. Raw lat, lon
        m_ll = LATLON_RE.match(q)
        if m_ll:
            lat = float(m_ll.group(1))
            lon = float(m_ll.group(2))
            if -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0:
                nearest = await find_nearest_metar_station(lat, lon, client)
                results.append(
                    {
                        "name": f"Coords {lat:.3f}, {lon:.3f}",
                        "lat": round(lat, 5),
                        "lon": round(lon, 5),
                        "grid": latlon_to_maidenhead(lat, lon, 6),
                        "icao": nearest["icao"] if nearest else None,
                        "timezone": "auto",
                        "country_code": "",
                        "region": f"Nearest METAR: {nearest['icao']} ({nearest['distance_km']} km)"
                        if nearest
                        else "Direct Coordinates",
                        "match_type": "coords",
                    }
                )
                return _cache_set(cache_key, results)

        # 2. Maidenhead Grid Square (e.g. FN10bs, CM96bo, JO22)
        if MAIDENHEAD_RE.match(q) and len(q) in (4, 6, 8):
            lat, lon = maidenhead_to_latlon(q)
            nearest = await find_nearest_metar_station(lat, lon, client)
            norm_grid = q[:2].upper() + q[2:4] + (q[4:6].lower() if len(q) >= 6 else "") + q[6:]
            results.append(
                {
                    "name": f"Grid {norm_grid}" + (f" ({nearest['name']})" if nearest else ""),
                    "lat": lat,
                    "lon": lon,
                    "grid": latlon_to_maidenhead(lat, lon, 6),
                    "icao": nearest["icao"] if nearest else None,
                    "timezone": "auto",
                    "country_code": "",
                    "region": f"Maidenhead Locator"
                    + (f" · METAR {nearest['icao']}" if nearest else ""),
                    "match_type": "grid",
                }
            )

        # 3. 4-char ICAO airport/METAR code (e.g. KUNV, KMRY, EGLL, RJTT)
        if ICAO_RE.match(q):
            icao = q.upper()
            try:
                r = await client.get(
                    "https://aviationweather.gov/api/data/stationinfo",
                    params={"ids": icao, "format": "json"},
                    timeout=8.0,
                )
                if r.status_code == 200:
                    rows = r.json()
                    if isinstance(rows, list) and rows and isinstance(rows[0], dict):
                        st = rows[0]
                        if st.get("lat") is not None and st.get("lon") is not None:
                            lat = float(st["lat"])
                            lon = float(st["lon"])
                            site = st.get("site") or icao
                            state = st.get("state") or ""
                            country = st.get("country") or ""
                            label = f"{site}" + (f", {state}" if state else "")
                            results.append(
                                {
                                    "name": f"{icao} — {label}",
                                    "lat": round(lat, 5),
                                    "lon": round(lon, 5),
                                    "grid": latlon_to_maidenhead(lat, lon, 6),
                                    "icao": icao,
                                    "timezone": "auto",
                                    "country_code": country,
                                    "region": f"ICAO Station · {state} {country}".strip(),
                                    "match_type": "icao",
                                }
                            )
            except Exception:
                pass

        # 4. City / Place search via Open-Meteo Geocoding API
        try:
            r = await client.get(
                "https://geocoding-api.open-meteo.com/v1/search",
                params={"name": q, "count": 8, "language": "en", "format": "json"},
                timeout=8.0,
            )
            if r.status_code == 200:
                data = r.json()
                if isinstance(data, dict):
                    for item in data.get("results") or []:
                        if not isinstance(item, dict):
                            continue
                        if item.get("latitude") is None or item.get("longitude") is None:
                            continue
                        try:
                            lat = float(item["latitude"])
                            lon = float(item["longitude"])
                        except (TypeError, ValueError):
                            continue
                        admin1 = item.get("admin1") or ""
                        country = item.get("country_code") or ""
                        name = item.get("name") or q
                        disp = f"{name}, {admin1}" if admin1 else f"{name}, {country}"
                        results.append(
                            {
                                "name": disp.strip(", "),
                                "lat": round(lat, 5),
                                "lon": round(lon, 5),
                                "grid": latlon_to_maidenhead(lat, lon, 6),
                                "icao": None,  # resolved on selection
                                "timezone": item.get("timezone") or "auto",
                                "country_code": country,
                                "region": f"{admin1} {country}".strip(),
                                "match_type": "place",
                            }
                        )
        except Exception:
            pass
    finally:
        if close_client:
            await client.aclose()

    if results:
        return _cache_set(cache_key, results[:10])
    stale = _cache_get_stale(cache_key)
    return stale if stale is not None else []
