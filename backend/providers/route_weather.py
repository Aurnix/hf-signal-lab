"""Time-Aware Marine & Expedition Passage Weather Router.

Routes coastal and offshore passages along great-circle legs, inserts intermediate
samples at most 80 nm or six hours apart, maps each sample's UTC ETA to the nearest NOAA
GFS 0.25° forecast hour, fetches required forecast hours concurrently via the local
GFS cache engine (`gfs_global`), and computes relative wind / point of sail,
Beaufort force, and marine wind hazard ratings.
"""
from __future__ import annotations

import asyncio
import math
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx

from . import gfs_global
from .forecast_cache import disk_inventory
from .health import parse_utc
from .weather import compass_dir

EARTH_RADIUS_NM = 3440.065
NM_TO_KM = 1.852
MAX_LEG_SAMPLE_NM = 80.0
MIN_WAYPOINTS = 2
MAX_WAYPOINTS = 16
MIN_SPEED_KT = 1.0
MAX_SPEED_KT = 80.0

_BEAUFORT_UPPER_KT: tuple[float, ...] = (
    1.0,   # 0: Calm
    4.0,   # 1: Light air (1-3 kt)
    7.0,   # 2: Light breeze (4-6 kt)
    11.0,  # 3: Gentle breeze (7-10 kt)
    17.0,  # 4: Moderate breeze (11-16 kt)
    22.0,  # 5: Fresh breeze (17-21 kt)
    28.0,  # 6: Strong breeze (22-27 kt)
    34.0,  # 7: Near gale (28-33 kt)
    41.0,  # 8: Gale (34-40 kt)
    48.0,  # 9: Strong gale (41-47 kt)
    56.0,  # 10: Storm (48-55 kt)
    64.0,  # 11: Violent storm (56-63 kt)
)

ROUTE_PRESETS: dict[str, dict[str, Any]] = {
    "monterey_santa_barbara": {
        "id": "monterey_santa_barbara",
        "label": "Monterey → Santa Barbara",
        "description": "Monterey Bay → Pt. Sur → Morro Bay → Pt. Conception → Santa Barbara",
        "default_speed_kt": 8.0,
        "waypoints": [
            {"name": "Monterey Bay", "lat": 36.6400, "lon": -121.9600},
            {"name": "Pt. Sur", "lat": 36.3060, "lon": -121.9300},
            {"name": "Morro Bay", "lat": 35.3690, "lon": -120.8950},
            {"name": "Pt. Conception", "lat": 34.4350, "lon": -120.4950},
            {"name": "Santa Barbara", "lat": 34.4000, "lon": -119.6850},
        ],
    },
    "monterey_sf": {
        "id": "monterey_sf",
        "label": "Monterey → Golden Gate",
        "description": "Monterey Bay → Santa Cruz → Half Moon Bay → Golden Gate",
        "default_speed_kt": 8.0,
        "waypoints": [
            {"name": "Monterey Bay", "lat": 36.6400, "lon": -121.9600},
            {"name": "Santa Cruz", "lat": 36.9350, "lon": -122.0550},
            {"name": "Half Moon Bay", "lat": 37.4500, "lon": -122.4850},
            {"name": "Golden Gate", "lat": 37.8100, "lon": -122.4850},
        ],
    },
    "boston_provincetown": {
        "id": "boston_provincetown",
        "label": "Boston → Provincetown",
        "description": "Boston Harbor → Stellwagen Bank → Provincetown / Cape Cod",
        "default_speed_kt": 10.0,
        "waypoints": [
            {"name": "Boston Harbor", "lat": 42.3450, "lon": -70.9550},
            {"name": "Stellwagen Bank", "lat": 42.3500, "lon": -70.3500},
            {"name": "Provincetown / Cape Cod", "lat": 42.0400, "lon": -70.1800},
        ],
    },
    "seattle_sanjuan": {
        "id": "seattle_sanjuan",
        "label": "Seattle → San Juan Islands",
        "description": "Seattle → Admiralty Inlet → Friday Harbor (San Juan Islands)",
        "default_speed_kt": 10.0,
        "waypoints": [
            {"name": "Seattle", "lat": 47.6100, "lon": -122.3900},
            {"name": "Admiralty Inlet", "lat": 48.1400, "lon": -122.7400},
            {"name": "Friday Harbor", "lat": 48.5350, "lon": -123.0050},
        ],
    },
    "san_diego_ensenada": {
        "id": "san_diego_ensenada",
        "label": "San Diego → Ensenada",
        "description": "San Diego → Coronado Islands → Ensenada",
        "default_speed_kt": 8.0,
        "waypoints": [
            {"name": "San Diego", "lat": 32.6700, "lon": -117.2450},
            {"name": "Coronado Islands", "lat": 32.4150, "lon": -117.2450},
            {"name": "Ensenada", "lat": 31.8550, "lon": -116.6450},
        ],
    },
}


def _finite_round(value: Any, digits: int = 1, default: float = 0.0) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(num):
        return default
    rounded = round(num, digits)
    return 0.0 if rounded == 0.0 else rounded


def _wrap_lon(lon: float) -> float:
    return ((lon + 180.0) % 360.0) - 180.0


def haversine_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance between two lat/lon points in nautical miles."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lon2 - lon1)
    a = (
        math.sin(dphi * 0.5) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlam * 0.5) ** 2
    )
    a = max(0.0, min(1.0, a))
    return 2.0 * EARTH_RADIUS_NM * math.asin(math.sqrt(a))


def initial_bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Initial great-circle forward azimuth in degrees [0, 360)."""
    if abs(lat2 - lat1) < 1e-12 and abs(_wrap_lon(lon2 - lon1)) < 1e-12:
        return 0.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dlam = math.radians(lon2 - lon1)
    y = math.sin(dlam) * math.cos(phi2)
    x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(dlam)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def _interpolate_gc(
    lat1: float, lon1: float, lat2: float, lon2: float, frac: float
) -> tuple[float, float]:
    """Spherical linear interpolation along the great circle between two points."""
    phi1, lam1 = math.radians(lat1), math.radians(lon1)
    phi2, lam2 = math.radians(lat2), math.radians(lon2)
    cos_delta = (
        math.sin(phi1) * math.sin(phi2)
        + math.cos(phi1) * math.cos(phi2) * math.cos(lam2 - lam1)
    )
    cos_delta = max(-1.0, min(1.0, cos_delta))
    delta = math.acos(cos_delta)
    if delta < 1e-9:
        dlon = _wrap_lon(lon2 - lon1)
        return lat1 + (lat2 - lat1) * frac, _wrap_lon(lon1 + dlon * frac)

    sin_delta = math.sin(delta)
    a = math.sin((1.0 - frac) * delta) / sin_delta
    b = math.sin(frac * delta) / sin_delta
    x = a * math.cos(phi1) * math.cos(lam1) + b * math.cos(phi2) * math.cos(lam2)
    y = a * math.cos(phi1) * math.sin(lam1) + b * math.cos(phi2) * math.sin(lam2)
    z = a * math.sin(phi1) + b * math.sin(phi2)
    lat = math.degrees(math.atan2(z, math.hypot(x, y)))
    lon = _wrap_lon(math.degrees(math.atan2(y, x)))
    return lat, lon


def beaufort_force(wind_kt: float) -> int:
    """Convert sustained wind speed in knots to WMO Beaufort force (0-12)."""
    speed = max(0.0, float(wind_kt)) if math.isfinite(wind_kt) else 0.0
    for force, upper_kt in enumerate(_BEAUFORT_UPPER_KT):
        if speed < upper_kt:
            return force
    return 12


def wind_hazard_level(wind_kt: float) -> str:
    """Marine wind hazard rating: 'ok' (<20 kt), 'warn' (20-33 kt), 'err' (>=34 kt)."""
    speed = float(wind_kt) if math.isfinite(wind_kt) else 0.0
    if speed >= 34.0:
        return "err"
    if speed >= 20.0:
        return "warn"
    return "ok"


def _hazard_summary(max_wind_kt: float, max_bf: int) -> str:
    return f"Sampled GFS winds — peak {max_wind_kt:.1f} kt (BF {max_bf})"


def relative_wind_analysis(
    course_deg: float, wind_from_deg: float, wind_kt: float
) -> dict[str, Any]:
    """Compute signed bow angle, headwind/crosswind components, and point of sail.

    Convention: `wind_from_deg` is meteorological direction wind blows FROM.
    `rel_angle_deg` is in (-180, +180], where 0° = dead ahead headwind,
    ±180° = dead astern tailwind, positive = starboard bow/beam/quarter.
    `headwind_kt` is positive for headwinds and negative for tailwinds.
    """
    spd = max(0.0, float(wind_kt)) if math.isfinite(wind_kt) else 0.0
    crs = float(course_deg) if math.isfinite(course_deg) else 0.0
    wdir = float(wind_from_deg) if math.isfinite(wind_from_deg) else 0.0

    rel_deg = ((wdir - crs + 180.0) % 360.0) - 180.0
    if rel_deg <= -180.0:
        rel_deg = 180.0
    rel_rad = math.radians(rel_deg)

    headwind_kt = spd * math.cos(rel_rad)
    crosswind_kt = spd * math.sin(rel_rad)
    abs_ang = abs(rel_deg)

    if abs_ang <= 25.0:
        pos = "DEAD AHEAD"
    elif abs_ang <= 60.0:
        pos = "CLOSE-HAULED"
    elif abs_ang <= 115.0:
        pos = "BEAM REACH"
    elif abs_ang <= 155.0:
        pos = "BROAD REACH"
    else:
        pos = "RUNNING / TAILWIND"

    return {
        "rel_angle_deg": _finite_round(rel_deg, 1),
        "headwind_kt": _finite_round(headwind_kt, 1),
        "crosswind_kt": _finite_round(crosswind_kt, 1),
        "point_of_sail": pos,
    }


def _parse_departure_utc(departure_utc: str | datetime | None) -> datetime:
    if departure_utc is None or departure_utc == "":
        return datetime.now(timezone.utc)
    if isinstance(departure_utc, datetime):
        if departure_utc.tzinfo is None:
            return departure_utc.replace(tzinfo=timezone.utc)
        return departure_utc.astimezone(timezone.utc)
    raw = str(departure_utc).strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    dt = datetime.fromisoformat(raw)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _normalize_waypoints(waypoints: Any) -> list[dict[str, Any]]:
    if not isinstance(waypoints, (list, tuple)):
        raise ValueError("waypoints must be a list of 2 to 16 coordinate dicts")
    if len(waypoints) < MIN_WAYPOINTS or len(waypoints) > MAX_WAYPOINTS:
        raise ValueError(f"Expected {MIN_WAYPOINTS}..{MAX_WAYPOINTS} waypoints, got {len(waypoints)}")

    normalized: list[dict[str, Any]] = []
    for idx, wp in enumerate(waypoints):
        if not isinstance(wp, dict):
            raise ValueError(f"Waypoint {idx} must be a dict with 'lat' and 'lon'")
        try:
            lat = float(wp["lat"])
            lon = float(wp["lon"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"Waypoint {idx} requires numeric 'lat' and 'lon'") from exc
        if not (math.isfinite(lat) and math.isfinite(lon)):
            raise ValueError(f"Waypoint {idx} coordinates must be finite numbers")
        if lat < -90.0 or lat > 90.0:
            raise ValueError(f"Waypoint {idx} latitude out of range [-90, 90]: {lat}")
        raw_name = wp.get("name")
        name = str(raw_name).strip() if raw_name is not None and str(raw_name).strip() else f"WP {idx + 1}"
        normalized.append({"name": name, "lat": lat, "lon": _wrap_lon(lon)})
    return normalized


async def _route_grids(
    client: httpx.AsyncClient, departure: datetime, points: list[dict[str, Any]], legs: list[dict[str, Any]],
) -> tuple[dict[int, dict[str, Any]], datetime, datetime, bool]:
    """Pin one run before selecting hours. Never substitute another cycle or lead."""
    hours = gfs_global.AVAILABLE_FHRS
    cycle = await gfs_global._ensure_active_cycle(client) if gfs_global.is_grib_decoder_available() else None
    disk_only = cycle is None
    if cycle is None:
        runs = await asyncio.to_thread(disk_inventory, gfs_global.GFS_CACHE_DIR, "gfs", hours)
        if not runs:
            raise RuntimeError("No wind rating. No GFS forecast is available. Connect or stage a forecast first.")
        start = datetime.fromisoformat(runs[0]["cycle_utc"])
        cycle = (start.strftime("%Y%m%d"), start.hour)
    else:
        start = datetime.strptime(cycle[0], "%Y%m%d").replace(hour=cycle[1], tzinfo=timezone.utc)
    end = start + timedelta(hours=max(hours))
    window = f"GFS window from {start:%Y-%m-%d %H:%M} to {end:%Y-%m-%d %H:%M} UTC."
    if departure < start or departure > end:
        raise ValueError(f"No wind rating. Departure is outside the forecast. {window} Choose a departure inside it.")
    for leg in legs:
        arrival = departure + timedelta(hours=leg["eta_end_h"])
        if arrival > end:
            raise ValueError(
                f"No wind rating. Leg {leg['index'] + 1} ends at {arrival:%Y-%m-%d %H:%M} UTC. "
                f"{window} Shorten the route or wait for a later run."
            )

    valid = {h: start + timedelta(hours=h) for h in hours}
    for pt in points:
        pt["eta"] = departure + timedelta(hours=pt["eta_h"])
        pt["target_fhr"] = min(hours, key=lambda h: abs(valid[h] - pt["eta"]))
    needed = sorted({pt["target_fhr"] for pt in points})
    # Each lead already fetches four fields concurrently. Bound parallel grid loads.
    slots = asyncio.Semaphore(2)

    async def load(h: int):
        async with slots:
            if disk_only:
                path = gfs_global._cycle_cache_path(*cycle, h)
                return await asyncio.to_thread(gfs_global._load_npz, path)
            return await gfs_global.ensure_global_gfs(client, fhr=h, stage_cycle=cycle)

    results = await asyncio.gather(*(load(h) for h in needed), return_exceptions=True)
    grids: dict[int, dict[str, Any]] = {}
    for h, grid in zip(needed, results):
        if (isinstance(grid, dict) and (grid.get("cycle_ymd"), grid.get("cycle_hour")) == cycle
                and grid.get("fhr") == h and parse_utc(grid.get("valid_time")) == valid[h]
                and all(getattr(grid.get(k), "shape", None) == (721, 1440) for k in ("prmsl", "tmp2m", "u10", "v10"))):
            grids[h] = grid
    missing = [h for h in needed if h not in grids]
    if missing:
        affected = [str(leg["index"] + 1) for leg in legs
                    if any(points[i]["target_fhr"] in missing for i in leg["point_indices"])]
        times = ", ".join(f"{valid[h]:%Y-%m-%d %H:%M}" for h in missing)
        label = "Leg" if len(affected) == 1 else "Legs"
        verb = "lacks" if len(affected) == 1 else "lack"
        raise RuntimeError(
            f"No wind rating. {label} {', '.join(affected)} {verb} forecast data for {times} UTC. "
            f"{window} Refresh that run and try again."
        )
    return grids, start, end, disk_only


async def compute_route_weather(
    waypoints: list[dict[str, Any]],
    speed_kt: float = 8.0,
    departure_utc: str | datetime | None = None,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Compute a time-aware NOAA GFS 0.25° passage forecast along great-circle legs."""
    wps = _normalize_waypoints(waypoints)
    try:
        spd_raw = float(speed_kt)
    except (TypeError, ValueError) as exc:
        raise ValueError("speed_kt must be a finite number") from exc
    if not math.isfinite(spd_raw):
        raise ValueError("speed_kt must be a finite number")
    spd = max(MIN_SPEED_KT, min(MAX_SPEED_KT, spd_raw))
    try:
        dep_dt = _parse_departure_utc(departure_utc)
    except (ValueError, OverflowError) as exc:
        raise ValueError("Enter a valid UTC departure time.") from exc

    # Build great-circle sample track and leg metadata
    raw_points: list[dict[str, Any]] = []
    leg_specs: list[dict[str, Any]] = []
    cumulative_nm = 0.0

    for leg_idx in range(len(wps) - 1):
        w1 = wps[leg_idx]
        w2 = wps[leg_idx + 1]
        leg_nm = haversine_nm(w1["lat"], w1["lon"], w2["lat"], w2["lon"])
        leg_bearing = initial_bearing_deg(w1["lat"], w1["lon"], w2["lat"], w2["lon"])
        eta_start_h = cumulative_nm / spd
        eta_end_h = (cumulative_nm + leg_nm) / spd

        leg_point_indices: list[int] = []
        if leg_idx == 0:
            raw_points.append(
                {
                    "name": w1["name"],
                    "is_waypoint": True,
                    "lat": w1["lat"],
                    "lon": w1["lon"],
                    "cumulative_nm": 0.0,
                    "eta_h": 0.0,
                    "course_deg": leg_bearing,
                }
            )
            leg_point_indices.append(0)
        else:
            leg_point_indices.append(len(raw_points) - 1)

        # Slow trips can cross several forecast hours within 80 nm. The horizon
        # bounds subdivision even for trips that will fail the coverage check.
        span_h = min(leg_nm / spd, max(gfs_global.AVAILABLE_FHRS))
        n_segments = max(1, math.ceil(leg_nm / MAX_LEG_SAMPLE_NM), math.ceil(span_h / 6))
        for seg_i in range(1, n_segments):
            frac = seg_i / n_segments
            ilat, ilon = _interpolate_gc(w1["lat"], w1["lon"], w2["lat"], w2["lon"], frac)
            seg_nm = leg_nm * frac
            seg_course = initial_bearing_deg(ilat, ilon, w2["lat"], w2["lon"])
            pt_idx = len(raw_points)
            raw_points.append(
                {
                    "name": f"L{leg_idx + 1} · {round(seg_nm)} nm",
                    "is_waypoint": False,
                    "lat": ilat,
                    "lon": ilon,
                    "cumulative_nm": cumulative_nm + seg_nm,
                    "eta_h": (cumulative_nm + seg_nm) / spd,
                    "course_deg": seg_course,
                }
            )
            leg_point_indices.append(pt_idx)

        cumulative_nm += leg_nm
        end_idx = len(raw_points)
        raw_points.append(
            {
                "name": w2["name"],
                "is_waypoint": True,
                "lat": w2["lat"],
                "lon": w2["lon"],
                "cumulative_nm": cumulative_nm,
                "eta_h": eta_end_h,
                "course_deg": (initial_bearing_deg(w2["lat"], w2["lon"], w1["lat"], w1["lon"]) + 180) % 360
                if leg_nm else leg_bearing,
            }
        )
        leg_point_indices.append(end_idx)

        leg_specs.append(
            {
                "index": leg_idx,
                "from_name": w1["name"],
                "to_name": w2["name"],
                "distance_nm": leg_nm,
                "bearing_deg": leg_bearing,
                "eta_start_h": eta_start_h,
                "eta_end_h": eta_end_h,
                "point_indices": leg_point_indices,
            }
        )

    close_client = client is None
    active_client = client or httpx.AsyncClient(timeout=20.0, headers=gfs_global.HEADERS)
    try:
        loaded_states, start, end, offline_fallback = await _route_grids(
            active_client, dep_dt, raw_points, leg_specs,
        )
    finally:
        if close_client:
            await active_client.aclose()

    # Sample GFS fields and compute marine telemetry for each point
    points_out: list[dict[str, Any]] = []

    for idx, pt in enumerate(raw_points):
        target_fhr = pt["target_fhr"]
        state = loaded_states[target_fhr]
        sample = gfs_global.sample_gfs_point(state, pt["lat"], pt["lon"])
        if not all(math.isfinite(sample[k]) for k in ("wind_kt", "wind_dir_deg", "pressure_hpa", "temp_c", "temp_f")):
            leg = next(spec for spec in leg_specs if idx in spec["point_indices"])
            valid_at = start + timedelta(hours=target_fhr)
            raise RuntimeError(
                f"No wind rating. Leg {leg['index'] + 1} has incomplete GFS data for {valid_at:%Y-%m-%d %H:%M} UTC."
            )

        pressure_hpa = _finite_round(sample.get("pressure_hpa"), 1)
        temp_c = _finite_round(sample.get("temp_c"), 1)
        temp_f = _finite_round(sample.get("temp_f"), 1)
        wind_kt = max(0.0, _finite_round(sample.get("wind_kt"), 1))
        wind_dir_deg = _finite_round(sample.get("wind_dir_deg"), 0) % 360.0
        wind_dir_card = str(sample.get("wind_dir_card") or ("CALM" if wind_kt <= 0.1 else compass_dir(wind_dir_deg)))

        bf = beaufort_force(wind_kt)
        hz = wind_hazard_level(wind_kt)
        rel = relative_wind_analysis(pt["course_deg"], wind_dir_deg, wind_kt)
        points_out.append(
            {
                "index": idx,
                "name": pt["name"],
                "is_waypoint": pt["is_waypoint"],
                "lat": _finite_round(pt["lat"], 4),
                "lon": _finite_round(pt["lon"], 4),
                "cumulative_nm": _finite_round(pt["cumulative_nm"], 1),
                "eta_h": _finite_round(pt["eta_h"], 2),
                "eta_utc": pt["eta"].isoformat(),
                "forecast_utc": state["valid_time"],
                "fhr": target_fhr,
                "course_deg": _finite_round(pt["course_deg"], 1) % 360.0,
                "pressure_hpa": pressure_hpa,
                "temp_c": temp_c,
                "temp_f": temp_f,
                "wind_kt": wind_kt,
                "wind_dir_deg": wind_dir_deg,
                "wind_dir_card": wind_dir_card,
                "beaufort": bf,
                "headwind_kt": rel["headwind_kt"],
                "crosswind_kt": rel["crosswind_kt"],
                "point_of_sail": rel["point_of_sail"],
                "hazard_level": hz,
            }
        )

    # Build leg summaries from sampled points
    legs_out: list[dict[str, Any]] = []
    for spec in leg_specs:
        leg_winds = [points_out[i]["wind_kt"] for i in spec["point_indices"]]
        leg_max_wind = max(leg_winds) if leg_winds else 0.0
        legs_out.append(
            {
                "index": spec["index"],
                "from_name": spec["from_name"],
                "to_name": spec["to_name"],
                "distance_nm": _finite_round(spec["distance_nm"], 1),
                "distance_km": _finite_round(spec["distance_nm"] * NM_TO_KM, 1),
                "bearing_deg": _finite_round(spec["bearing_deg"], 1) % 360.0,
                "bearing_card": compass_dir(spec["bearing_deg"]),
                "eta_start_h": _finite_round(spec["eta_start_h"], 2),
                "eta_end_h": _finite_round(spec["eta_end_h"], 2),
                "max_wind_kt": _finite_round(leg_max_wind, 1),
                "hazard_level": wind_hazard_level(leg_max_wind),
            }
        )

    # Passage summary statistics
    total_hours = cumulative_nm / spd
    arrival_dt = dep_dt + timedelta(hours=total_hours)
    winds = [p["wind_kt"] for p in points_out]
    pressures = [p["pressure_hpa"] for p in points_out if p["pressure_hpa"] > 0.0]
    lats = [p["lat"] for p in points_out]
    lons = [p["lon"] for p in points_out]

    max_wind_kt = max(winds) if winds else 0.0
    max_bf = max((p["beaufort"] for p in points_out), default=0)
    min_pressure = min(pressures) if pressures else 0.0
    max_pressure = max(pressures) if pressures else 0.0
    hazard_level = wind_hazard_level(max_wind_kt)

    # Distance-weighted trapezoidal average headwind across the passage
    if cumulative_nm > 0.0 and len(points_out) >= 2:
        weighted_sum = 0.0
        for leg in leg_specs:
            indices = leg["point_indices"]
            first = points_out[indices[0]]
            # A shared waypoint displays its arrival course. Reproject the same
            # wind along the outgoing course for this leg's first segment.
            previous = relative_wind_analysis(leg["bearing_deg"], first["wind_dir_deg"], first["wind_kt"])["headwind_kt"]
            for i, j in zip(indices, indices[1:]):
                distance = raw_points[j]["cumulative_nm"] - raw_points[i]["cumulative_nm"]
                current = points_out[j]["headwind_kt"]
                weighted_sum += (previous + current) * 0.5 * distance
                previous = current
        avg_headwind_kt = weighted_sum / cumulative_nm
    else:
        avg_headwind_kt = (
            sum(p["headwind_kt"] for p in points_out) / len(points_out) if points_out else 0.0
        )

    return {
        "offline_fallback": offline_fallback,
        "cycle_label": f"{start:%Y-%m-%d %H}Z",
        "used_fhrs": sorted(loaded_states),
        "summary": {
            "total_nm": _finite_round(cumulative_nm, 1),
            "total_km": _finite_round(cumulative_nm * NM_TO_KM, 1),
            "total_hours": _finite_round(total_hours, 2),
            "speed_kt": _finite_round(spd, 1),
            "departure_utc": dep_dt.isoformat(),
            "arrival_utc": arrival_dt.isoformat(),
            "coverage_start_utc": start.isoformat(),
            "coverage_end_utc": end.isoformat(),
            "max_wind_kt": _finite_round(max_wind_kt, 1),
            "max_beaufort": max_bf,
            "min_pressure_hpa": _finite_round(min_pressure, 1),
            "max_pressure_hpa": _finite_round(max_pressure, 1),
            "avg_headwind_kt": _finite_round(avg_headwind_kt, 1),
            "hazard_level": hazard_level,
            "hazard_summary": _hazard_summary(max_wind_kt, max_bf),
            "bounds": {
                "lat_min": _finite_round(min(lats), 4),
                "lat_max": _finite_round(max(lats), 4),
                "lon_min": _finite_round(min(lons), 4),
                "lon_max": _finite_round(max(lons), 4),
            },
            "offline_fallback": offline_fallback,
        },
        "legs": legs_out,
        "points": points_out,
    }
