"""Live NOAA SWPC Space Weather & QTH-calibrated HF Band Propagation engine."""
from __future__ import annotations

from collections import OrderedDict
import asyncio
import math
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx

from .maidenhead import solar_elevation_deg

HEADERS = {"User-Agent": "HF-AI-Signal-Lab/1.0"}
_CACHE_MAX_ENTRIES = 32
_CACHE: OrderedDict[str, tuple[float, Any]] = OrderedDict()
_LAST_SWPC_FETCH_UTC: str | None = None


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
    kp: float,
    a_index: int,
    bz_nt: float | None,
    xray_flux: float | None,
    xray_class: str,
    wind_kms: int | None,
    scales: dict[str, Any],
) -> list[dict[str, str]]:
    """Build operator storm/flare/IMF alert list from live SWPC telemetry."""
    alerts: list[dict[str, str]] = []

    if kp >= 7.0:
        alerts.append(
            {
                "code": "KP_SEVERE",
                "level": "err",
                "title": f"Severe Geomagnetic Storm (Kp {kp:.1f})",
                "detail": f"Planetary Kp {kp:.1f} (A≈{a_index}) — polar blackout, deep HF depression, wide aurora.",
            }
        )
    elif kp >= 5.0:
        alerts.append(
            {
                "code": "KP_STORM",
                "level": "err",
                "title": f"Geomagnetic Storm (Kp {kp:.1f})",
                "detail": f"Planetary Kp {kp:.1f} (A≈{a_index}) — elevated high-latitude absorption, degraded 10–20m DX.",
            }
        )
    elif kp >= 4.0:
        alerts.append(
            {
                "code": "KP_ACTIVE",
                "level": "warn",
                "title": f"Unsettled Geomagnetic Field (Kp {kp:.1f})",
                "detail": f"Planetary Kp {kp:.1f} (A≈{a_index}) — monitor polar paths and F2-layer stability.",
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


async def get_space_weather(
    lat: float = 40.79,
    lon: float = -77.86,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Fetch live NOAA SWPC solar & geomagnetic telemetry and compute QTH propagation."""
    global _LAST_SWPC_FETCH_UTC
    cached = _cache_get("swpc_raw", 300.0)
    if cached is None:
        stale = _cache_get_stale("swpc_raw")
        urls = {
            "sfi": "https://services.swpc.noaa.gov/products/summary/10cm-flux.json",
            "kp": "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json",
            "wind": "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json",
            "mag": "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json",
            "xray": "https://services.swpc.noaa.gov/json/goes/primary/xrays-6-hour.json",
            "scales": "https://services.swpc.noaa.gov/products/noaa-scales.json",
            "sunspots": "https://services.swpc.noaa.gov/json/solar-cycle/observed-solar-cycle-indices.json",
        }
        close_client = client is None
        if client is None:
            client = httpx.AsyncClient(timeout=10.0, headers=HEADERS)
        try:
            resps = await asyncio.gather(
                *(client.get(u, timeout=10.0) for u in urls.values()), return_exceptions=True
            )
        finally:
            if close_client:
                await client.aclose()

        raw: dict[str, Any] = {}
        ok_count = 0
        for key, resp in zip(urls.keys(), resps):
            parsed = None
            if isinstance(resp, httpx.Response) and resp.status_code == 200:
                try:
                    parsed = resp.json()
                    ok_count += 1
                except Exception:
                    parsed = None
            if parsed is not None:
                raw[key] = parsed
            elif isinstance(stale, dict) and stale.get(key) is not None:
                raw[key] = stale[key]
            else:
                raw[key] = None

        if ok_count > 0:
            cached = _cache_set("swpc_raw", raw)
            _LAST_SWPC_FETCH_UTC = datetime.now(timezone.utc).isoformat()
        elif isinstance(stale, dict):
            cached = stale
        else:
            cached = raw

    # Parse SFI (supports both list[{"flux": ...}] and legacy dict{"Flux": ...})
    sfi = 140.0
    sfi_raw = cached.get("sfi")
    if isinstance(sfi_raw, list) and sfi_raw:
        sfi_raw = sfi_raw[-1]
    if isinstance(sfi_raw, dict):
        try:
            sfi = float(sfi_raw.get("flux") or sfi_raw.get("Flux") or 140.0)
        except Exception:
            pass

    # Parse Kp & 72h Kp history
    kp = 2.0
    a_index = 8
    kp_history: list[dict[str, Any]] = []
    kp_rows = cached.get("kp")
    if isinstance(kp_rows, list) and len(kp_rows) > 1:
        # Handle both list-of-lists (header + rows) and list-of-dicts
        if isinstance(kp_rows[0], list):
            for row in kp_rows[1:][-24:]:
                try:
                    kval = float(row[1])
                    aval = int(float(row[2])) if len(row) > 2 and row[2] else _kp_to_a_est(kval)
                    kp_history.append({"time": str(row[0]), "kp": round(kval, 2), "a": aval})
                except Exception:
                    continue
        elif isinstance(kp_rows[0], dict):
            for row in kp_rows[-24:]:
                try:
                    kval = float(row.get("Kp") or row.get("kp_index") or 2.0)
                    aval = int(float(row.get("a_running") or _kp_to_a_est(kval)))
                    kp_history.append({"time": str(row.get("time_tag") or ""), "kp": round(kval, 2), "a": aval})
                except Exception:
                    continue
        if kp_history:
            kp = kp_history[-1]["kp"]
            a_index = kp_history[-1]["a"]
    kp_delta_3h = (
        round(kp_history[-1]["kp"] - kp_history[-2]["kp"], 2)
        if len(kp_history) >= 2
        else None
    )

    # Parse Solar Wind & IMF Bz (supports list[{"proton_speed": ...}] and legacy dict)
    wind_kms = None
    wind_raw = cached.get("wind")
    if isinstance(wind_raw, list) and wind_raw:
        wind_raw = wind_raw[-1]
    if isinstance(wind_raw, dict):
        try:
            val = wind_raw.get("proton_speed") or wind_raw.get("WindSpeed")
            if val is not None:
                wind_kms = int(round(float(val)))
        except Exception:
            pass

    bz_nt = None
    bt_nt = None
    mag_raw = cached.get("mag")
    if isinstance(mag_raw, list) and mag_raw:
        mag_raw = mag_raw[-1]
    if isinstance(mag_raw, dict):
        try:
            bz_val = mag_raw.get("bz_gsm") if mag_raw.get("bz_gsm") is not None else mag_raw.get("Bz")
            bt_val = mag_raw.get("bt") if mag_raw.get("bt") is not None else mag_raw.get("Bt")
            if bz_val is not None:
                bz_nt = round(float(bz_val), 1)
            if bt_val is not None:
                bt_nt = round(float(bt_val), 1)
        except Exception:
            pass

    # Parse GOES 6h X-ray flux (long wavelength 0.1-0.8nm channel)
    xray_flux = 1.2e-6
    xray_measured = False
    xray_peak_6h: float | None = None
    xray_peak_class = "—"
    xray_series: list[dict[str, Any]] = []
    if isinstance(cached.get("xray"), list):
        long_rows = [r for r in cached["xray"] if isinstance(r, dict) and r.get("energy") == "0.1-0.8nm"]
        if not long_rows:
            long_rows = [r for r in cached["xray"] if isinstance(r, dict)]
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
        if long_rows:
            try:
                latest_f = float(long_rows[-1]["flux"])
                if latest_f > 0 and math.isfinite(latest_f):
                    xray_flux = latest_f
                    xray_measured = True
            except Exception:
                pass
    xray_class, xray_state = _xray_class(xray_flux)

    # Parse Sunspot Number (latest monthly observed or estimate from SFI)
    sunspot_num = max(0, int(round((sfi - 63.0) * 1.15)))
    if isinstance(cached.get("sunspots"), list) and cached["sunspots"]:
        try:
            latest = cached["sunspots"][-1]
            if latest.get("ssn") is not None:
                sunspot_num = int(round(float(latest["ssn"])))
        except Exception:
            pass

    # Parse NOAA R/S/G scales
    scales = {"R": "R0", "S": "S0", "G": "G0", "R_text": "none", "S_text": "none", "G_text": "none"}
    if isinstance(cached.get("scales"), dict):
        now_sc = cached["scales"].get("0") or {}
        for k in ("R", "S", "G"):
            blk = now_sc.get(k) or {}
            if blk.get("Scale") is not None:
                scales[k] = f"{k}{blk['Scale']}"
                scales[f"{k}_text"] = blk.get("Text") or "none"

    now_utc = datetime.now(timezone.utc)
    prop = _compute_hf_propagation(sfi=sfi, kp=kp, xray_flux=xray_flux, lat=lat, lon=lon)
    storm_alerts = _build_storm_alerts(
        kp=kp,
        a_index=a_index,
        bz_nt=bz_nt,
        xray_flux=xray_flux if xray_measured else None,
        xray_class=xray_class,
        wind_kms=wind_kms,
        scales=scales,
    )
    vhf_status = _compute_vhf_status(kp=kp, bz_nt=bz_nt, sfi=sfi, lat=lat, now=now_utc)
    muf_24h = _compute_muf_24h(sfi=sfi, kp=kp, lat=lat, lon=lon, now=now_utc)

    return {
        "fetched_at": _LAST_SWPC_FETCH_UTC or now_utc.isoformat(),
        "sfi": round(sfi, 1),
        "sunspots": sunspot_num,
        "kp": round(kp, 2),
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
