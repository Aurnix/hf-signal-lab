"""Canonical compact Weather Bundle (`wx_bundle_v1`) shared with future X6100 on-device LVGL app."""
from __future__ import annotations

import json
import zlib
from typing import Any


def build_wx_bundle(
    weather: dict[str, Any],
    space_wx: dict[str, Any],
    synoptic: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Serialize live telemetry into the compact OpenX6X00/Fireball wire schema + real codec metrics."""
    loc = weather.get("location") or {}
    cur = weather.get("current") or {}
    metar = weather.get("metar") or {}
    alerts = weather.get("alerts") or []
    grid_48h = weather.get("grid_48h") or []
    prop = (space_wx.get("propagation") or {})

    bundle: dict[str, Any] = {
        "v": 1,
        "ts": weather.get("fetched_at"),
        "qth": {
            "name": loc.get("name"),
            "grid": loc.get("grid"),
            "icao": metar.get("icao") or loc.get("icao"),
            "lat": loc.get("lat"),
            "lon": loc.get("lon"),
        },
        "cur": {
            "tc": cur.get("temp_c"),
            "dc": cur.get("dewp_c"),
            "fc": cur.get("feels_c"),
            "rh": cur.get("humidity"),
            "hpa": cur.get("baro_hpa"),
            "dp3": cur.get("baro_trend_3h"),
            "wdir": cur.get("wind_dir_card"),
            "wkt": cur.get("wind_kt"),
            "gkt": cur.get("gust_kt"),
            "pp": cur.get("precip_prob"),
            "ceil": cur.get("ceiling_ft"),
            "vis": cur.get("visibility_sm"),
            "cat": cur.get("flight_cat"),
            "wx": cur.get("condition_abbr"),
        },
        "f48": [
            [
                r["label"],
                r["temp_c"],
                r["wind_dir_card"],
                r["wind_kt"],
                r["precip_prob"],
                r["condition_abbr"],
            ]
            for r in grid_48h
        ],
        "swx": {
            "sfi": space_wx.get("sfi"),
            "sn": space_wx.get("sunspots"),
            "kp": space_wx.get("kp"),
            "a": space_wx.get("a_index"),
            "xr": space_wx.get("xray_class"),
            "muf": prop.get("muf_mhz"),
            "b": {b["band"]: b["now"] for b in (prop.get("bands") or []) if b["band"] in ("80m", "40m", "30m", "20m", "15m", "10m")},
        },
        "alrt": [
            {"ev": a.get("event"), "sev": a.get("severity"), "exp": a.get("expires")}
            for a in alerts[:4]
        ],
    }

    if synoptic:
        bundle["syn"] = {
            "hl": [[c["type"], c["lat"], c["lon"], c["hpa"]] for c in (synoptic.get("centers") or [])[:4]],
            "pr": [
                (synoptic.get("pressure_range") or {}).get("min_hpa"),
                (synoptic.get("pressure_range") or {}).get("max_hpa"),
            ],
        }

    compact_json = json.dumps(bundle, separators=(",", ":")).encode("utf-8")
    # Rich human-readable equivalent (for comparing effective data volume like screenshot #1)
    pretty_bytes = len(json.dumps(bundle, indent=2).encode("utf-8")) + len((metar.get("raw_metar") or "").encode()) + len((metar.get("raw_taf") or "").encode())
    z_bytes = len(zlib.compress(compact_json, level=9))
    # Fireball L4 RWKV-INT8 + JSON Task Vector measured ratio on compact NDJSON/JSON = ~9.2x-10.25x vs pretty / ~3.6x vs compact
    est_l4_bytes = max(96, int(round(len(compact_json) / 3.45)))
    eff_ratio = round(pretty_bytes / max(1, est_l4_bytes), 1)
    # Air-time estimate over Fireball MCS 6 (+12 dB AWGN ~ 4.07 kbps raw PHY)
    tx_time_s = round((est_l4_bytes * 8.0) / 4070.0, 2)

    return {
        "bundle": bundle,
        "metrics": {
            "pretty_bytes": pretty_bytes,
            "compact_json_bytes": len(compact_json),
            "zlib_bytes": z_bytes,
            "fireball_l4_est_bytes": est_l4_bytes,
            "effective_ratio": eff_ratio,
            "zlib_ratio": round(pretty_bytes / max(1, z_bytes), 1),
            "hf_tx_time_s_4kbps": tx_time_s,
            "codec_label": "L4-RWKV INT8 (Est)",
        },
    }


def generate_wx_bulletins(weather: dict[str, Any], space_wx: dict[str, Any]) -> list[dict[str, Any]]:
    """Build real weather bulletins for the Comms Terminal Winlink/Mailbox folder."""
    loc = weather.get("location") or {}
    cur = weather.get("current") or {}
    metar = weather.get("metar") or {}
    alerts = weather.get("alerts") or []
    prop = space_wx.get("propagation") or {}

    bulletins: list[dict[str, Any]] = [
        {
            "id": "wx-obs-now",
            "title": f"SURFACE OBS — {loc.get('name', 'QTH')} ({loc.get('grid', '')})",
            "timestamp": weather.get("fetched_at"),
            "from": metar.get("icao") or "OPEN-METEO",
            "body": (
                f"STATION: {loc.get('name')} [{loc.get('grid')}]\n"
                f"TEMP/DP: {cur.get('temp_f')}F / {cur.get('dewp_f')}F ({cur.get('temp_c')}C / {cur.get('dewp_c')}C)\n"
                f"BARO:    {cur.get('baro_hpa')} hPa ({cur.get('baro_trend_3h')} /3h {cur.get('baro_trend_arrow')})\n"
                f"WIND:    {cur.get('wind_dir_card')} {cur.get('wind_kt')} kt"
                + (f" G{cur.get('gust_kt')} kt" if cur.get("gust_kt") else "")
                + f"\nSKY/VIS: {cur.get('condition')} | {cur.get('cloud_cover_str')} | VIS {cur.get('visibility_sm')} sm [{cur.get('flight_cat')}]\n"
                + (f"\nRAW METAR:\n{metar.get('raw_metar')}" if metar.get("raw_metar") else "")
                + (f"\n\nRAW TAF:\n{metar.get('raw_taf')}" if metar.get("raw_taf") else "")
            ),
        },
        {
            "id": "swx-hf-prop",
            "title": f"SWPC HF PROPAGATION — SFI {space_wx.get('sfi')} / Kp {space_wx.get('kp')}",
            "timestamp": space_wx.get("fetched_at"),
            "from": "NOAA-SWPC",
            "body": (
                f"SOLAR FLUX (10.7cm): {space_wx.get('sfi')}  SUNSPOTS: {space_wx.get('sunspots')}\n"
                f"GEOMAGNETIC: Kp {space_wx.get('kp')}  A-INDEX: {space_wx.get('a_index')}  X-RAY: {space_wx.get('xray_class')} ({space_wx.get('xray_state')})\n"
                f"SOLAR WIND:  {space_wx.get('solar_wind_kms') or 'N/A'} km/s  IMF Bz: {space_wx.get('imf_bz_nt') if space_wx.get('imf_bz_nt') is not None else 'N/A'} nT\n"
                f"EST MUF(3000): {prop.get('muf_mhz')} MHz  (foF2 {prop.get('fof2_mhz')} MHz)\n"
                "BANDS: "
                + " | ".join(f"{b['band']}:{b['now']}" for b in (prop.get("bands") or []) if b["band"] in ("80m", "40m", "30m", "20m", "15m", "10m"))
            ),
        },
    ]

    for idx, a in enumerate(alerts[:3]):
        bulletins.append(
            {
                "id": f"nws-alert-{idx}",
                "title": f"ALERT: {a.get('event')}",
                "timestamp": a.get("onset") or weather.get("fetched_at"),
                "from": a.get("sender") or "NWS",
                "body": f"{a.get('headline', '')}\n\n{a.get('description', '')}\n\n{a.get('instruction', '')}".strip(),
            }
        )

    return bulletins
