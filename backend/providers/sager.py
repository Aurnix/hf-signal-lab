"""Local Sager Weathercaster adapted from Aurnix/Sager-Weather-Forecaster.

The MIT-licensed lookup data, original text and source revision are bundled in
sager_data. Keep the large table on the server and return only the result.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from functools import lru_cache
import json
from pathlib import Path
from typing import Any

from .health import number


@lru_cache(maxsize=1)
def _table() -> dict:
    return json.loads((Path(__file__).parent / "sager_data" / "forecast.json").read_text(encoding="utf-8"))


def lookup(wind: str, turn: str, band: int, trend: int, sky: int) -> dict[str, str]:
    data = _table()
    letter = "Z" if wind == "calm" else data["WIND_LETTER"][f"{wind},{turn}"]
    weather, *directions, speed = data["SAGER_TABLE"][f"{letter},{band},{trend},{sky}"]
    # The card supplies the Wind label and shows velocity on a separate row.
    names = [data["z_wind_direction"][i].strip().removesuffix(" winds,") for i in directions]
    return {
        "outlook": data["z_forecast"][weather].strip(),
        "wind": " early, changing to ".join(names),
        "speed": data["z_wind_velocities"][speed].strip(),
    }


def pressure_band(hpa: float) -> int:
    # The source gives approximate hPa cutoffs and exact dial marks in inHg.
    inches = hpa * 0.0295299831
    return 1 + sum(inches < mark for mark in (30.4, 30.1, 29.9, 29.7, 29.5, 29.2, 28.8))


def pressure_trend(change: float) -> int:
    # Six-hour MSLP change in hPa. The dial only specifies verbal categories.
    if abs(change) <= 0.68:
        return 3
    steps = 2 if abs(change) > 1.4 else 1
    return 3 - steps if change > 0 else 3 + steps


def sky_code(current: dict) -> int | None:
    # Use actual precipitation and condition codes, never a chance of rain.
    code = current.get("weather_code")
    if (number(current.get("precipitation")) or 0) > 0 or code in (
        51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99
    ):
        return 5
    cloud = number(current.get("cloud_cover"))
    if cloud is not None and 0 <= cloud <= 100:
        return 1 + sum(cloud > threshold for threshold in (20, 50, 80))
    return {0: 1, 1: 2, 2: 2, 3: 4, 45: 4, 48: 4}.get(code)


def _wind(speed: float, direction: float | None, old_speed: float | None,
          old_direction: float | None) -> tuple[str, str] | None:
    # Open-Meteo reports km/h. Bearings below one knot are not meaningful.
    if speed < 1.852:
        return "calm", "STEADY"
    if direction is None or not 0 <= direction <= 360:
        return None
    wind = ("N", "NE", "E", "SE", "S", "SW", "W", "NW")[int((direction + 22.5) // 45) % 8]
    if old_speed is not None and 0 <= old_speed < 1.852:
        return wind, "STEADY"
    if old_direction is None or not 0 <= old_direction <= 360:
        return None
    delta = (direction - old_direction + 180) % 360 - 180
    return wind, "VEERING" if delta >= 45 else "BACKING" if delta <= -45 else "STEADY"


def forecast(data: dict[str, Any], lat: float, *, now: datetime | None = None) -> dict[str, str] | None:
    """Use paired hourly model readings, never a METAR altimeter or future lead."""
    if lat <= 25:
        return None
    current = data.get("current") or {}
    hourly = data.get("hourly") or {}
    times = hourly.get("time") or []
    try:
        local = datetime.fromisoformat(current["time"]).replace(minute=0, second=0, microsecond=0)
        offset = timezone(timedelta(seconds=data.get("utc_offset_seconds", 0)))
        observed = local.replace(tzinfo=offset).astimezone(timezone.utc)
        age = (now or datetime.now(timezone.utc)) - observed
        if not timedelta(minutes=-5) <= age <= timedelta(minutes=90):
            return None
        index = times.index(local.isoformat(timespec="minutes"))
        earlier = (local - timedelta(hours=6)).isoformat(timespec="minutes")
        if index < 6 or times[index - 6] != earlier:
            return None
    except (KeyError, TypeError, ValueError, OverflowError):
        return None

    def at(key: str, i: int) -> float | None:
        values = hourly.get(key) or []
        return number(values[i]) if i < len(values) else None

    pressure = at("pressure_msl", index)
    previous = at("pressure_msl", index - 6)
    speed = at("wind_speed_10m", index)
    sky = sky_code(current)
    if (pressure is None or previous is None or not 800 <= pressure <= 1100 or
            not 800 <= previous <= 1100 or speed is None or speed < 0 or sky is None):
        return None
    wind = _wind(speed, at("wind_direction_10m", index), at("wind_speed_10m", index - 6),
                 at("wind_direction_10m", index - 6))
    if wind is None:
        return None
    result = lookup(*wind, pressure_band(pressure), pressure_trend(round(pressure - previous, 3)), sky)
    return {**result, "as_of": observed.isoformat()}
