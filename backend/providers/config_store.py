"""Persistent user configuration, saved locations, PWS sensors, and app settings."""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from .maidenhead import latlon_to_maidenhead

CONFIG_DIR = Path.home() / ".hf-signal-lab"
CONFIG_PATH = CONFIG_DIR / "config.json"
_CONFIG_LOCK = threading.RLock()


UNIT_CHOICES = {
    "temperature": ("°F", "°C"),
    "wind": ("kt", "km/h", "mph", "m/s"),
    "pressure": ("hPa", "inHg"),
    "visibility": ("sm", "km", "nm"),
    "distance": ("nm", "km", "mi"),
    "height": ("ft", "m"),
    "ceiling": ("ft", "m"),
    "rain": ("mm", "in"),
    "snow": ("cm", "in"),
}


def valid_units(value: Any) -> bool:
    if isinstance(value, str):
        return value in ("imperial", "metric", "aviation")
    return (isinstance(value, dict) and value.keys() == UNIT_CHOICES.keys()
            and all(value[k] in choices for k, choices in UNIT_CHOICES.items()))


def default_config() -> dict[str, Any]:
    return {
        "callsign": "KB3FKJ",
        "theme_id": "signal_lab",
        "units": "imperial",  # preset name or independent display units
        "forecast_model": "best_match",  # best_match | gfs_seamless | ecmwf_ifs025
        "active_location_id": "state-college-pa",
        "locations": [
            {
                "id": "state-college-pa",
                "name": "State College, PA",
                "lat": 40.7934,
                "lon": -77.8600,
                "grid": latlon_to_maidenhead(40.7934, -77.8600, 6),
                "icao": "KUNV",
                "timezone": "America/New_York",
                "country_code": "US",
                "region": "Pennsylvania",
            },
            {
                "id": "pacific-grove-ca",
                "name": "Pacific Grove / Monterey, CA",
                "lat": 36.6177,
                "lon": -121.9166,
                "grid": latlon_to_maidenhead(36.6177, -121.9166, 6),
                "icao": "KMRY",
                "timezone": "America/Los_Angeles",
                "country_code": "US",
                "region": "California",
            },
            {
                "id": "boston-ma",
                "name": "Boston, MA (NMF)",
                "lat": 42.3601,
                "lon": -71.0589,
                "grid": latlon_to_maidenhead(42.3601, -71.0589, 6),
                "icao": "KBOS",
                "timezone": "America/New_York",
                "country_code": "US",
                "region": "Massachusetts",
            },
            {
                "id": "new-orleans-la",
                "name": "New Orleans, LA (NMG)",
                "lat": 29.9511,
                "lon": -90.0715,
                "grid": latlon_to_maidenhead(29.9511, -90.0715, 6),
                "icao": "KMSY",
                "timezone": "America/Chicago",
                "country_code": "US",
                "region": "Louisiana",
            },
            {
                "id": "seattle-wa",
                "name": "Seattle, WA",
                "lat": 47.6062,
                "lon": -122.3321,
                "grid": latlon_to_maidenhead(47.6062, -122.3321, 6),
                "icao": "KSEA",
                "timezone": "America/Los_Angeles",
                "country_code": "US",
                "region": "Washington",
            },
        ],
        "pws": {
            "enabled": False,
            "mode": "ecowitt_push",  # ecowitt_push | ambient_cloud | wu_pws | custom_json
            "station_name": "Backyard WS-2902",
            "prefer_local_surface": True,
            "ambient_api_key": "",
            "ambient_app_key": "",
            "ambient_mac": "",
            "wu_station_id": "",
            "wu_api_key": "",
            "custom_url": "",
            "custom_headers": {},
            "poll_interval_s": 60,
        },
        "radio": {
            "mode": "sim",  # sim (Phase 1) | rigctld (Phase 2)
            "rig_model": "X6100 / IC-7300 [SIM]",
            "rigctld_host": "10.0.0.124",
            "rigctld_port": 4532,
            "active_station_id": "nmf-boston",
            "vfo_a_hz": 9110000,
            "vfo_b_hz": 7074000,
            "rig_mode": "USB-D",
            "filter_hz": 2400,
        },
        "map_layers": {
            "radar": True,
            "isobars": True,
            "wind_barbs": True,
            "sat_ir": False,
            "grayline": True,
            "fronts": True,
            "metar_pins": True,
            "buoys": True,
            "hf_rx": True,
            "offline_map": False,
        },
    }


def load_config() -> dict[str, Any]:
    base = default_config()
    if not CONFIG_PATH.exists():
        save_config(base)
        return base
    try:
        stored = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        if not isinstance(stored, dict):
            return base
        # Deep-merge top-level dicts so new keys from upgrades always appear
        for k, v in stored.items():
            if isinstance(v, dict) and isinstance(base.get(k), dict):
                merged = dict(base[k])
                merged.update(v)
                base[k] = merged
            else:
                base[k] = v
        if not valid_units(base.get("units")):
            base["units"] = "imperial"
        # Ensure active_location_id points to an existing location
        locs = base.get("locations")
        if isinstance(locs, list) and locs:
            loc_ids = {loc["id"] for loc in locs if isinstance(loc, dict) and "id" in loc}
            if base.get("active_location_id") not in loc_ids and loc_ids:
                base["active_location_id"] = next(
                    loc["id"] for loc in locs if isinstance(loc, dict) and "id" in loc
                )
        return base
    except Exception:
        return base


def save_config(cfg: dict[str, Any]) -> dict[str, Any]:
    """Atomically write config.json via temp file in same directory + os.replace."""
    payload = json.dumps(cfg, indent=2)
    with _CONFIG_LOCK:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(
            dir=str(CONFIG_DIR),
            prefix=".config.",
            suffix=".tmp",
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
                tmp_file.write(payload)
                tmp_file.flush()
                os.fsync(tmp_file.fileno())
            for attempt in range(3):
                try:
                    os.replace(tmp_path, CONFIG_PATH)
                    tmp_path = ""
                    break
                except PermissionError:
                    if attempt == 2:
                        raise
                    time.sleep(0.01 * (attempt + 1))
        finally:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
    return cfg


def get_active_location(cfg: dict[str, Any]) -> dict[str, Any]:
    active_id = cfg.get("active_location_id")
    for loc in cfg.get("locations", []):
        if loc.get("id") == active_id:
            return loc
    if cfg.get("locations"):
        return cfg["locations"][0]
    return default_config()["locations"][0]


def add_location(cfg: dict[str, Any], loc: dict[str, Any], make_active: bool = True) -> dict[str, Any]:
    lat = float(loc["lat"])
    lon = float(loc["lon"])
    new_loc = {
        "id": loc.get("id") or f"loc-{uuid.uuid4().hex[:8]}",
        "name": str(loc.get("name") or f"{lat:.2f}, {lon:.2f}"),
        "lat": round(lat, 5),
        "lon": round(lon, 5),
        "grid": loc.get("grid") or latlon_to_maidenhead(lat, lon, 6),
        "icao": (loc.get("icao") or "").upper() or None,
        "timezone": loc.get("timezone") or "auto",
        "country_code": (loc.get("country_code") or "").upper(),
        "region": loc.get("region") or "",
    }
    # Update existing if same id, else append
    existing = [x for x in cfg["locations"] if x["id"] != new_loc["id"]]
    existing.append(new_loc)
    cfg["locations"] = existing
    if make_active:
        cfg["active_location_id"] = new_loc["id"]
    save_config(cfg)
    return new_loc


def remove_location(cfg: dict[str, Any], loc_id: str) -> dict[str, Any]:
    remaining = [x for x in cfg["locations"] if x["id"] != loc_id]
    if not remaining:
        raise ValueError("Cannot remove the last remaining location")
    cfg["locations"] = remaining
    if cfg.get("active_location_id") == loc_id:
        cfg["active_location_id"] = remaining[0]["id"]
    save_config(cfg)
    return cfg
