"""Live NOAA SWPC Space Weather & QTH-calibrated HF Band Propagation engine."""
from __future__ import annotations

from collections import OrderedDict
import asyncio
import math
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx

from .health import cached_status, number
from .maidenhead import solar_elevation_deg

HEADERS = {"User-Agent": "HF-AI-Signal-Lab/1.0"}
_CACHE_MAX_ENTRIES = 32
_CACHE: OrderedDict[str, tuple[float, Any, datetime]] = OrderedDict()


def _cache_set(key: str, value: Any) -> Any:
    _CACHE[key] = (time.monotonic(), value, datetime.now(timezone.utc))
    _CACHE.move_to_end(key)
    while len(_CACHE) > _CACHE_MAX_ENTRIES:
        _CACHE.popitem(last=False)
    return value


def _xray_class(flux: float | None) -> tuple[str, str]:
    if flux is None or flux <= 0:
        return ("A0.0", "Quiet")
    if flux < 1e-7:
        return (f"A{flux / 1e-8:.1f}", "Quiet")
    if flux < 1e-6:
        return (f"B{flux / 1e-7:.1f}", "Quiet")
    if flux < 1e-5:
        return (f"C{flux / 1e-6:.1f}", "Quiet" if flux < 5e-6 else "Active")
    if flux < 1e-4:
        return (f"M{flux / 1e-5:.1f}", "Moderate Flare")
    return (f"X{flux / 1e-4:.1f}", "Major Flare")


def _kp_to_a_est(kp: float) -> int:
    # Standard NOAA Kp -> Ap lookup approximation
    table = [0, 2, 4, 7, 15, 27, 48, 80, 140, 240, 400]
    idx = max(0, min(9, int(round(kp))))
    return table[idx]


def _estimate_fof2_muf(sfi: float, kp: float, el_deg: float) -> tuple[float, float]:
    """Empirical foF2 & MUF(3000) estimate from SFI, Kp storm depression, and solar elevation."""
    cos_z = max(0.08, math.sin(math.radians(max(4.0, el_deg + 8.0))))
    fof2 = (2.8 + 0.048 * max(65.0, min(280.0, sfi))) * (0.58 + 0.42 * math.sqrt(cos_z))
    if kp >= 4.0:
        fof2 *= max(0.55, 1.0 - 0.08 * (kp - 3.0))
    muf_3000 = round(max(6.5, min(48.0, fof2 * 2.95)), 1)
    return (fof2, muf_3000)


def _compute_muf_24h(
    sfi: float,
    kp: float,
    lat: float,
    lon: float,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Compute hourly foF2 & MUF(3000) outlook for the next 24 hours at (lat, lon)."""
    base = now if now is not None else datetime.now(timezone.utc)
    if base.tzinfo is None:
        base = base.replace(tzinfo=timezone.utc)
    else:
        base = base.astimezone(timezone.utc)
    points: list[dict[str, Any]] = []
    for offset_h in range(24):
        dt_step = base + timedelta(hours=offset_h)
        el_deg = solar_elevation_deg(lat, lon, dt_step)
        fof2, muf_3000 = _estimate_fof2_muf(sfi=sfi, kp=kp, el_deg=el_deg)
        points.append(
            {
                "offset_h": offset_h,
                "utc_hour": dt_step.hour,
                "solar_el_deg": round(el_deg, 1),
                "fof2_mhz": round(fof2, 1),
                "muf_mhz": muf_3000,
            }
        )
    return points


def _parse_scale_level(scale_str: Any) -> int:
    if not scale_str:
        return 0
    s = str(scale_str).strip().upper()
    if len(s) >= 2 and s[0] in ("R", "S", "G"):
        try:
            return int(s[1:])
        except ValueError:
            return 0
    return 0


def _build_storm_alerts(
    kp: float | None,
    a_index: int | None,
    bz_nt: float | None,
    xray_flux: float | None,
    xray_class: str,
    wind_kms: int | None,
    scales: dict[str, Any],
) -> list[dict[str, str]]:
    """Build operator storm/flare/IMF alert list from live SWPC telemetry."""
    alerts: list[dict[str, str]] = []

    if kp is not None and kp >= 7.0:
        alerts.append(
            {
                "code": "KP_SEVERE",
                "level": "err",
                "title": f"Severe Geomagnetic Storm (Kp {kp:.1f})",
                "detail": f"Planetary Kp {kp:.1f} (A≈{a_index if a_index is not None else '—'}) — polar blackout, deep HF depression, wide aurora.",
            }
        )
    elif kp is not None and kp >= 5.0:
        alerts.append(
            {
                "code": "KP_STORM",
                "level": "err",
                "title": f"Geomagnetic Storm (Kp {kp:.1f})",
                "detail": f"Planetary Kp {kp:.1f} (A≈{a_index if a_index is not None else '—'}) — elevated high-latitude absorption, degraded 10–20m DX.",
            }
        )
    elif kp is not None and kp >= 4.0:
        alerts.append(
            {
                "code": "KP_ACTIVE",
                "level": "warn",
                "title": f"Unsettled Geomagnetic Field (Kp {kp:.1f})",
                "detail": f"Planetary Kp {kp:.1f} (A≈{a_index if a_index is not None else '—'}) — monitor polar paths and F2-layer stability.",
            }
        )

    if bz_nt is not None and bz_nt <= -5.0:
        if bz_nt <= -10.0:
            alerts.append(
                {
                    "code": "IMF_BZ_SOUTH_STRONG",
                    "level": "err",
                    "title": f"Strong Southward IMF Bz ({bz_nt:.1f} nT)",
                    "detail": "Heavy magnetospheric coupling — rapid Kp escalation and auroral expansion likely.",
                }
            )
        else:
            alerts.append(
                {
                    "code": "IMF_BZ_SOUTH",
                    "level": "warn",
                    "title": f"Southward IMF Bz ({bz_nt:.1f} nT)",
                    "detail": "Enhanced solar-wind coupling increases odds of active geomagnetic conditions.",
                }
            )

    if xray_flux is not None and xray_flux >= 1e-5:
        is_severe = xray_flux >= 5e-5
        alerts.append(
            {
                "code": "XRAY_FLARE_X" if xray_flux >= 1e-4 else "XRAY_FLARE_M",
                "level": "err" if is_severe else "warn",
                "title": f"{'Major' if xray_flux >= 1e-4 else 'Moderate'} Solar Flare ({xray_class})",
                "detail": "Sunlit D-layer radio absorption spike — low/mid HF fadeout risk on daylit paths.",
            }
        )

    if wind_kms is not None and wind_kms >= 550:
        alerts.append(
            {
                "code": "SOLAR_WIND_FAST",
                "level": "err" if wind_kms >= 750 else "warn",
                "title": f"High-Speed Solar Wind ({wind_kms} km/s)",
                "detail": "Elevated stream velocity compressing the magnetosphere — sustained geomagnetic unrest possible.",
            }
        )

    scale_meta = {
        "R": ("Radio Blackout", "D-layer absorption on sunlit HF paths."),
        "S": ("Solar Radiation", "Polar cap absorption (PCA) degrading transpolar HF."),
        "G": ("Geomagnetic Storm", "F2 MUF depression and auroral oval expansion."),
    }
    for key in ("R", "S", "G"):
        level_num = _parse_scale_level(scales.get(key))
        if level_num >= 1:
            label, impact = scale_meta[key]
            text = str(scales.get(f"{key}_text") or "active")
            alerts.append(
                {
                    "code": f"NOAA_{key}{level_num}",
                    "level": "err" if level_num >= 3 else "warn",
                    "title": f"NOAA {key}{level_num} {label} ({text})",
                    "detail": impact,
                }
            )

    alerts.sort(key=lambda a: (0 if a["level"] == "err" else 1, a["code"]))
    return alerts


def _compute_vhf_status(
    kp: float,
    bz_nt: float | None,
    sfi: float,
    lat: float,
    now: datetime | None = None,
) -> dict[str, str]:
    """Estimate 6m Sporadic-E and 6m/2m Aurora backscatter potential for QTH latitude."""
    dt = now if now is not None else datetime.now(timezone.utc)
    month = dt.month
    abs_lat = abs(lat)
    north = lat >= 0.0
    aim_dir = "North" if north else "South"

    # 6m Sporadic-E seasonality (hemisphere-aware)
    peak_months = (5, 6, 7, 8) if north else (11, 12, 1, 2)
    minor_months = (12, 1) if north else (6, 7)
    shoulder_months = (4, 9) if north else (3, 10)

    if 18.0 <= abs_lat <= 62.0:
        if month in peak_months:
            six_m_es = "HIGH (PEAK SEASON)" if kp < 5.0 else "MOD (STORM MIX)"
        elif month in minor_months:
            six_m_es = "POSSIBLE (WINTER PEAK)" if kp < 5.0 else "LOW–MOD"
        elif month in shoulder_months:
            six_m_es = "LOW–MOD"
        elif abs_lat <= 35.0 and sfi >= 170.0:
            six_m_es = "LOW (Es) · F2/TEP"
        else:
            six_m_es = "LOW"
    elif abs_lat < 18.0:
        six_m_es = "TEP POSSIBLE" if sfi >= 150.0 else "LOW"
    else:
        six_m_es = "LOW (HIGH-LAT)"

    # Effective geomagnetic drive boosted by southward IMF Bz
    bz_boost = 0.0
    if bz_nt is not None:
        if bz_nt <= -10.0:
            bz_boost = 1.5
        elif bz_nt <= -5.0:
            bz_boost = 0.8
    eff_kp = kp + bz_boost

    aurora = "QUIET"
    aurora_tone = "ok"
    if eff_kp >= 7.0 and abs_lat >= 36.0:
        aurora = "STRONG (6m/2m)"
        aurora_tone = "err"
    elif (eff_kp >= 5.0 and abs_lat >= 43.0) or (eff_kp >= 6.0 and abs_lat >= 35.0):
        aurora = "LIKELY (6m/2m)"
        aurora_tone = "warn"
    elif (eff_kp >= 4.0 and abs_lat >= 50.0) or (eff_kp >= 4.8 and abs_lat >= 38.0):
        aurora = f"POSSIBLE ({aim_dir.upper()})"
        aurora_tone = "warn"
    elif eff_kp >= 6.0:
        aurora = "HIGH-LAT ACTIVE"
        aurora_tone = "warn"

    bz_note = f", Bz {bz_nt:.1f}" if bz_nt is not None else ""
    if aurora_tone != "ok":
        detail = (
            f"{abs_lat:.0f}°{'N' if north else 'S'} · Kp {kp:.1f}{bz_note}. "
            f"Beam {aim_dir} for CW/SSB aurora (50/144); check 50.313 FT8."
        )
    else:
        detail = (
            f"{abs_lat:.0f}°{'N' if north else 'S'} · Kp {kp:.1f}{bz_note}. "
            f"Quiet oval; watch 50.313 FT8 for Es openings."
        )

    return {
        "six_m_es": six_m_es,
        "aurora": aurora,
        "aurora_tone": aurora_tone,
        "detail": detail,
    }


def _compute_hf_propagation(
    sfi: float,
    kp: float,
    xray_flux: float,
    lat: float,
    lon: float,
) -> dict[str, Any]:
    """Compute realistic QTH solar-elevation-aware MUF and 10-band HF conditions."""
    el_deg = solar_elevation_deg(lat, lon)
    is_day = el_deg > -4.0
    is_grayline = -8.0 <= el_deg <= 8.0

    fof2, muf_3000 = _estimate_fof2_muf(sfi=sfi, kp=kp, el_deg=el_deg)

    # D-layer radio blackout penalty from M/X class X-ray flares on sunlit side
    d_abs = 0.0
    if is_day and xray_flux >= 1e-5:
        d_abs = min(3.0, math.log10(xray_flux / 1e-5) + 1.0)

    def rate_band(freq_mhz: float, day_mode: bool) -> dict[str, Any]:
        # High bands need MUF >= freq; low bands suffer daytime D-layer absorption
        if freq_mhz <= 5.5:
            if day_mode:
                score = 2.0 - d_abs - (0.5 if kp >= 5 else 0.0)
            else:
                score = 3.8 - (0.45 * max(0.0, kp - 2.0))
        elif freq_mhz <= 10.5:
            score = (3.4 if not day_mode else 3.0) - 0.4 * d_abs - 0.3 * max(0.0, kp - 3.0)
            if is_grayline:
                score += 0.5
        else:
            ratio = muf_3000 / freq_mhz
            if ratio >= 1.25:
                score = 4.0
            elif ratio >= 1.02:
                score = 3.2
            elif ratio >= 0.85:
                score = 2.1
            else:
                score = 0.9
            score -= 0.35 * max(0.0, kp - 3.0)
            if not day_mode and freq_mhz >= 18.0:
                score -= 1.1
            if day_mode and d_abs > 1.2 and freq_mhz <= 15.0:
                score -= 0.7 * d_abs

        if score >= 3.5:
            status = "OPEN" if freq_mhz >= 14.0 else "GOOD"
            tone = "ok"
        elif score >= 2.6:
            status = "GOOD"
            tone = "ok"
        elif score >= 1.7:
            status = "FAIR"
            tone = "warn"
        else:
            status = "POOR"
            tone = "err"
        return {"status": status, "tone": tone, "score": round(max(0.0, min(4.0, score)), 2)}

    band_defs = [
        ("160m", 1.85),
        ("80m", 3.60),
        ("60m", 5.35),
        ("40m", 7.10),
        ("30m", 10.12),
        ("20m", 14.10),
        ("17m", 18.10),
        ("15m", 21.10),
        ("12m", 24.92),
        ("10m", 28.40),
    ]
    bands: list[dict[str, Any]] = []
    for name, mhz in band_defs:
        day_r = rate_band(mhz, True)
        night_r = rate_band(mhz, False)
        now_r = day_r if is_day else night_r
        bands.append(
            {
                "band": name,
                "freq_mhz": mhz,
                "now": now_r["status"],
                "tone": now_r["tone"],
                "day": day_r["status"],
                "day_tone": day_r["tone"],
                "night": night_r["status"],
                "night_tone": night_r["tone"],
            }
        )

    return {
        "solar_elevation_deg": round(el_deg, 1),
        "is_day": is_day,
        "is_grayline": is_grayline,
        "fof2_mhz": round(fof2, 1),
        "muf_mhz": muf_3000,
        "bands": bands,
    }


_URLS = {
    "sfi": "https://services.swpc.noaa.gov/products/summary/10cm-flux.json",
    "kp": "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json",
    "wind": "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json",
    "mag": "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json",
    "xray": "https://services.swpc.noaa.gov/json/goes/primary/xrays-6-hour.json",
    "scales": "https://services.swpc.noaa.gov/products/noaa-scales.json",
    "sunspots": "https://services.swpc.noaa.gov/json/solar-cycle/observed-solar-cycle-indices.json",
}


def _last(raw: Any) -> dict:
    row = raw[-1] if isinstance(raw, list) and raw else raw
    return row if isinstance(row, dict) else {}


def _kp_samples(raw: Any) -> list[dict]:
    samples = []
    for row in raw[-25:] if isinstance(raw, list) else []:
        if isinstance(row, dict):
            k = number(row.get("Kp", row.get("kp_index")))
            a = number(row.get("a_running"))
            stamp = row.get("time_tag")
        elif isinstance(row, list) and len(row) >= 2:
            stamp, k = row[0], number(row[1])
            a = number(row[2]) if len(row) > 2 else None
        else:
            continue
        if k is not None and 0 <= k <= 9:
            samples.append({"time": str(stamp or ""), "kp": round(k, 2),
                            "a": int(a) if a is not None else _kp_to_a_est(k)})
    return samples[-24:]


def _flux_rows(raw: Any) -> list[dict]:
    return [r for r in raw if isinstance(r, dict) and r.get("energy", "0.1-0.8nm") == "0.1-0.8nm"
            and (number(r.get("flux")) or 0) > 0] if isinstance(raw, list) else []


def _usable(key: str, raw: Any) -> bool:
    row = _last(raw)
    if key == "kp":
        return bool(_kp_samples(raw))
    if key == "xray":
        return bool(_flux_rows(raw))
    if key == "scales":
        current = row.get("0")
        return isinstance(current, dict) and all(
            isinstance(current.get(k), dict) and str(current[k].get("Scale")) in "012345"
            and len(str(current[k].get("Scale"))) == 1 for k in "RSG"
        )
    fields = {"sfi": ("flux", "Flux"), "wind": ("proton_speed", "WindSpeed"),
              "mag": ("bz_gsm", "Bz", "bt", "Bt"), "sunspots": ("ssn",)}
    return any(v is not None and (key == "mag" or v >= (0 if key == "sunspots" else 1))
               for v in (number(row.get(name)) for name in fields[key]))


# Separate a timely HTTP retrieval from the age of a dated observation.
# Kp is reported for three-hour intervals. Leave room for publication lag.
_OBS_LIMIT = {"kp": 6 * 3600, "xray": 30 * 60, "sfi": 48 * 3600, "wind": 3600, "mag": 3600}


def _observation_time(key: str, data: Any) -> datetime | None:
    if key not in _OBS_LIMIT:
        return None
    if key == "kp":
        samples = _kp_samples(data)
        stamp = samples[-1]["time"] if samples else None
    else:
        stamp = _last(_flux_rows(data) if key == "xray" else data).get("time_tag")
    if not stamp:
        return None
    try:
        # The tabular SWPC products omit the UTC suffix.
        dt = datetime.fromisoformat(str(stamp))
        return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError, OverflowError):
        return None


async def _product(client: httpx.AsyncClient, key: str) -> tuple[Any, dict]:
    entry = _CACHE.get(key)
    # Read legacy aggregate cache entries without renewing their timestamps.
    if entry is None and "swpc_raw" in _CACHE:
        stamp, products, *rest = _CACHE["swpc_raw"]
        if products.get(key) is not None:
            entry = (stamp, products[key], *rest)
    if entry is None or time.monotonic() - entry[0] >= 300:
        try:
            response = await client.get(_URLS[key], timeout=10.0)
            data = response.json() if response.status_code == 200 else None
            if _usable(key, data):
                _cache_set(key, data)
                entry = _CACHE[key]
        except (httpx.HTTPError, ValueError, TypeError):
            pass
    value = entry[1] if entry else None
    return value, cached_status("SWPC", entry, 300, observed=_observation_time(key, value),
                                max_age=_OBS_LIMIT.get(key))


async def get_space_weather(
    lat: float = 40.79,
    lon: float = -77.86,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Keep last-good retrieval times independent for each SWPC product."""
    if client is None:
        async with httpx.AsyncClient(timeout=10.0, headers=HEADERS) as owned:
            return await get_space_weather(lat, lon, owned)
    products = await asyncio.gather(*(_product(client, k) for k in _URLS))
    health = {k: pair[1] for k, pair in zip(_URLS, products)}
    cached = {k: pair[0] for k, pair in zip(_URLS, products)}
    sfi_raw = _last(cached["sfi"])
    sfi = number(sfi_raw.get("flux", sfi_raw.get("Flux")))
    kp_history = _kp_samples(cached["kp"])
    kp = kp_history[-1]["kp"] if kp_history else None
    a_index = kp_history[-1]["a"] if kp_history else None
    kp_delta_3h = round(kp - kp_history[-2]["kp"], 2) if len(kp_history) >= 2 else None

    wind_raw = _last(cached["wind"])
    wind = number(wind_raw.get("proton_speed", wind_raw.get("WindSpeed")))
    wind_kms = round(wind) if wind is not None else None
    mag = _last(cached["mag"])
    bz_nt = number(mag.get("bz_gsm", mag.get("Bz")))
    bt_nt = number(mag.get("bt", mag.get("Bt")))

    xray_flux = xray_peak_6h = None
    xray_peak_class = "—"
    xray_series: list[dict[str, Any]] = []
    long_rows = _flux_rows(cached.get("xray"))
    if long_rows:
        valid_fluxes: list[tuple[int, float]] = []
        for idx, row in enumerate(long_rows):
            try:
                f = float(row["flux"])
                if f > 0 and math.isfinite(f):
                    valid_fluxes.append((idx, f))
            except Exception:
                continue
        peak_idx: int | None = None
        if valid_fluxes:
            peak_idx, xray_peak_6h = max(valid_fluxes, key=lambda item: item[1])
            xray_peak_class = _xray_class(xray_peak_6h)[0]
        step = max(1, len(long_rows) // 48)
        sample_indices = set(range(0, len(long_rows), step))
        if peak_idx is not None:
            sample_indices.add(peak_idx)
        if long_rows:
            sample_indices.add(len(long_rows) - 1)
        for idx in sorted(sample_indices):
            row = long_rows[idx]
            try:
                f = float(row["flux"])
                if f > 0 and math.isfinite(f):
                    xray_series.append({"time": row.get("time_tag", ""), "flux": f})
            except Exception:
                continue
        xray_flux = float(long_rows[-1]["flux"])
    xray_class, xray_state = _xray_class(xray_flux) if xray_flux else ("—", "Unavailable")
    ssn = number(_last(cached.get("sunspots")).get("ssn"))
    sunspot_num = round(ssn) if ssn is not None and ssn >= 0 else None
    scales = {"R": "R—", "S": "S—", "G": "G—", "R_text": "unknown", "S_text": "unknown", "G_text": "unknown"}
    if isinstance(cached.get("scales"), dict):
        now_sc = cached["scales"].get("0") or {}
        for k in ("R", "S", "G"):
            blk = now_sc.get(k) or {}
            if blk.get("Scale") is not None:
                scales[k] = f"{k}{blk['Scale']}"
                scales[f"{k}_text"] = blk.get("Text") or "none"

    now_utc = datetime.now(timezone.utc)
    def fresh(key):
        return health[key]["state"] == "fresh"

    ready = sfi is not None and kp is not None and fresh("sfi") and fresh("kp")
    el = solar_elevation_deg(lat, lon)
    prop = {"solar_elevation_deg": round(el, 1), "is_day": el > -4,
            "is_grayline": abs(el) <= 8, "muf_mhz": None, "fof2_mhz": None, "bands": []}
    if ready and fresh("xray") and xray_flux is not None:
        prop = _compute_hf_propagation(sfi=sfi, kp=kp, xray_flux=xray_flux, lat=lat, lon=lon)
    storm_alerts = _build_storm_alerts(
        kp=kp if fresh("kp") else None, a_index=a_index,
        bz_nt=bz_nt if fresh("mag") else None,
        xray_flux=xray_flux if fresh("xray") else None,
        xray_class=xray_class, wind_kms=wind_kms if fresh("wind") else None,
        scales=scales if fresh("scales") else {},
    )
    vhf_status = _compute_vhf_status(kp=kp, bz_nt=bz_nt if fresh("mag") else None,
                                     sfi=sfi, lat=lat, now=now_utc) if ready else None
    muf_24h = _compute_muf_24h(sfi=sfi, kp=kp, lat=lat, lon=lon, now=now_utc) if ready else []
    return {
        "health": health,
        "fetched_at": min((h["received_at"] for h in health.values() if h["received_at"]), default=None),
        "sfi": round(sfi, 1) if sfi is not None else None,
        "sunspots": sunspot_num,
        "kp": kp,
        "kp_delta_3h": kp_delta_3h,
        "a_index": a_index,
        "xray_flux": xray_flux,
        "xray_class": xray_class,
        "xray_state": xray_state,
        "xray_peak_6h": xray_peak_6h,
        "xray_peak_class": xray_peak_class,
        "solar_wind_kms": wind_kms,
        "imf_bz_nt": bz_nt,
        "imf_bt_nt": bt_nt,
        "scales": scales,
        "storm_alerts": storm_alerts,
        "vhf_status": vhf_status,
        "kp_history": kp_history,
        "xray_series": xray_series,
        "muf_24h": muf_24h,
        "propagation": prop,
    }
