"""Universal location lookup: city names, Maidenhead grids, ICAO codes, and lat/lon."""
from __future__ import annotations

import re
from typing import Any

import httpx

from .maidenhead import MAIDENHEAD_RE, haversine_km, latlon_to_maidenhead, maidenhead_to_latlon

LATLON_RE = re.compile(
    r"^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]+\s*(-?\d+(?:\.\d+)?)\s*$"
)
ICAO_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]{3}$")

HEADERS = {"User-Agent": "HF-AI-Signal-Lab/1.0 (https://github.com/Aurnix)"}


async def find_nearest_metar_station(
    lat: float, lon: float, client: httpx.AsyncClient | None = None
) -> dict[str, Any] | None:
    """Find the nearest reporting METAR station to (lat, lon) via AviationWeather.gov."""
    close_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=8.0, headers=HEADERS)
    try:
        for delta in (0.9, 2.2, 4.5):
            bbox = f"{lat - delta:.3f},{lon - delta:.3f},{lat + delta:.3f},{lon + delta:.3f}"
            resp = await client.get(
                "https://aviationweather.gov/api/data/metar",
                params={"bbox": bbox, "format": "json"},
            )
            if resp.status_code != 200:
                continue
            rows = resp.json()
            if not isinstance(rows, list) or not rows:
                continue
            best = None
            best_d = 1e9
            for row in rows:
                slat = row.get("lat")
                slon = row.get("lon")
                icao = row.get("icaoId")
                if slat is None or slon is None or not icao:
                    continue
                d = haversine_km(lat, lon, float(slat), float(slon))
                if d < best_d:
                    best_d = d
                    best = {
                        "icao": str(icao).upper(),
                        "name": row.get("name") or str(icao).upper(),
                        "lat": float(slat),
                        "lon": float(slon),
                        "distance_km": round(d, 1),
                    }
            if best:
                return best
    except Exception:
        return None
    finally:
        if close_client:
            await client.aclose()
    return None


async def search_locations(query: str) -> list[dict[str, Any]]:
    """Resolve city, Maidenhead grid square, ICAO station, or lat/lon into candidate locations."""
    q = query.strip()
    if not q:
        return []

    results: list[dict[str, Any]] = []
    async with httpx.AsyncClient(timeout=8.0, headers=HEADERS) as client:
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
                return results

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
                )
                if r.status_code == 200:
                    rows = r.json()
                    if isinstance(rows, list) and rows:
                        st = rows[0]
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
            )
            if r.status_code == 200:
                data = r.json()
                for item in data.get("results") or []:
                    lat = float(item["latitude"])
                    lon = float(item["longitude"])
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

    return results[:10]
