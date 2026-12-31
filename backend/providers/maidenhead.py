"""Maidenhead locator math, great-circle geometry, and solar terminator calculations."""
from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from typing import Any

MAIDENHEAD_RE = re.compile(r"^[A-Ra-r]{2}[0-9]{2}([A-Xa-x]{2})?([0-9]{2})?$")


def latlon_to_maidenhead(lat: float, lon: float, precision: int = 6) -> str:
    """Convert WGS84 lat/lon to a 4-, 6-, or 8-char Maidenhead grid square."""
    lat = max(-89.9999, min(89.9999, lat))
    lon = ((lon + 180.0) % 360.0) - 180.0

    adj_lon = lon + 180.0
    adj_lat = lat + 90.0

    field_lon = int(adj_lon // 20)
    field_lat = int(adj_lat // 10)
    rem_lon = adj_lon - field_lon * 20
    rem_lat = adj_lat - field_lat * 10

    sq_lon = int(rem_lon // 2)
    sq_lat = int(rem_lat // 1)
    rem_lon -= sq_lon * 2
    rem_lat -= sq_lat * 1

    grid = f"{chr(ord('A') + field_lon)}{chr(ord('A') + field_lat)}{sq_lon}{sq_lat}"
    if precision <= 4:
        return grid

    sub_lon = int(rem_lon * 12)
    sub_lat = int(rem_lat * 24)
    sub_lon = max(0, min(23, sub_lon))
    sub_lat = max(0, min(23, sub_lat))
    grid += f"{chr(ord('a') + sub_lon)}{chr(ord('a') + sub_lat)}"
    if precision <= 6:
        return grid

    ext_lon = int((rem_lon * 12 - sub_lon) * 10)
    ext_lat = int((rem_lat * 24 - sub_lat) * 10)
    return f"{grid}{max(0, min(9, ext_lon))}{max(0, min(9, ext_lat))}"


def maidenhead_to_latlon(grid: str) -> tuple[float, float]:
    """Convert 4-, 6-, or 8-char Maidenhead locator to center (lat, lon)."""
    g = grid.strip()
    if not MAIDENHEAD_RE.match(g):
        raise ValueError(f"Invalid Maidenhead grid square: {grid}")

    lon = (ord(g[0].upper()) - ord("A")) * 20.0 - 180.0
    lat = (ord(g[1].upper()) - ord("A")) * 10.0 - 90.0
    lon += int(g[2]) * 2.0
    lat += int(g[3]) * 1.0

    if len(g) >= 6:
        lon += (ord(g[4].lower()) - ord("a")) * (2.0 / 24.0)
        lat += (ord(g[5].lower()) - ord("a")) * (1.0 / 24.0)
        if len(g) == 8:
            lon += int(g[6]) * (2.0 / 240.0) + (1.0 / 240.0)
            lat += int(g[7]) * (1.0 / 240.0) + (0.5 / 240.0)
        else:
            lon += 1.0 / 24.0
            lat += 0.5 / 24.0
    else:
        lon += 1.0
        lat += 0.5

    return (round(lat, 5), round(lon, 5))


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in km."""
    r = 6371.0088
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


def initial_bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Initial great-circle bearing in degrees [0, 360)."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def subsolar_point(dt: datetime | None = None) -> tuple[float, float]:
    """Compute approximate subsolar point (lat_deg, lon_deg) for UTC datetime."""
    if dt is None:
        dt = datetime.now(timezone.utc)
    elif dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)

    # Julian Day relative to J2000.0
    y, m, d = dt.year, dt.month, dt.day
    ut_hours = dt.hour + dt.minute / 60.0 + dt.second / 3600.0
    if m <= 2:
        y -= 1
        m += 12
    a = y // 100
    b = 2 - a + a // 4
    jd = int(365.25 * (y + 4716)) + int(30.6001 * (m + 1)) + d + b - 1524.5 + ut_hours / 24.0
    n = jd - 2451545.0

    # Mean longitude & anomaly (deg)
    L = (280.460 + 0.9856474 * n) % 360.0
    g = math.radians((357.528 + 0.9856003 * n) % 360.0)
    lam = math.radians(L + 1.915 * math.sin(g) + 0.020 * math.sin(2 * g))
    eps = math.radians(23.439 - 0.0000004 * n)

    dec = math.asin(math.sin(eps) * math.sin(lam))
    ra = math.atan2(math.cos(eps) * math.sin(lam), math.cos(lam))

    # GMST in radians
    gmst_deg = (280.46061837 + 360.98564736629 * n) % 360.0
    sub_lon = math.degrees(ra) - gmst_deg
    sub_lon = ((sub_lon + 180.0) % 360.0) - 180.0
    sub_lat = math.degrees(dec)
    return (round(sub_lat, 4), round(sub_lon, 4))


def solar_elevation_deg(lat: float, lon: float, dt: datetime | None = None) -> float:
    """Compute solar elevation angle at (lat, lon) in degrees."""
    sub_lat, sub_lon = subsolar_point(dt)
    p1 = math.radians(lat)
    p2 = math.radians(sub_lat)
    dl = math.radians(lon - sub_lon)
    sin_el = math.sin(p1) * math.sin(p2) + math.cos(p1) * math.cos(p2) * math.cos(dl)
    return math.degrees(math.asin(max(-1.0, min(1.0, sin_el))))


def grayline_terminator(dt: datetime | None = None, step_deg: int = 3) -> dict[str, Any]:
    """Return subsolar point and GeoJSON-compatible terminator curve & night polygon."""
    sub_lat, sub_lon = subsolar_point(dt)
    dec_rad = math.radians(sub_lat)
    # Guard exact equinox division by zero
    if abs(dec_rad) < 1e-4:
        dec_rad = 1e-4 if dec_rad >= 0 else -1e-4

    coords: list[list[float]] = []
    for lon in range(-180, 181, step_deg):
        ha = math.radians(lon - sub_lon)
        lat_rad = math.atan(-math.cos(ha) / math.tan(dec_rad))
        lat_deg = max(-85.0, min(85.0, math.degrees(lat_rad)))
        coords.append([float(lon), round(lat_deg, 3)])

    # Close night polygon toward dark pole
    dark_pole_lat = -85.0 if sub_lat >= 0 else 85.0
    night_ring = list(coords) + [[180.0, dark_pole_lat], [-180.0, dark_pole_lat], coords[0]]
    return {
        "subsolar": {"lat": sub_lat, "lon": sub_lon},
        "terminator_line": coords,
        "night_polygon": night_ring,
    }
