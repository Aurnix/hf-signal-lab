"""Live NOAA SWPC Space Weather & QTH-calibrated HF Band Propagation engine."""
from __future__ import annotations

from collections import OrderedDict
import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from .maidenhead import solar_elevation_deg

HEADERS = {"User-Agent": "HF-AI-Signal-Lab/1.0"}
_CACHE_MAX_ENTRIES = 32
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

    # Empirical foF2 & MUF(3000) estimate driven by SFI, solar zenith angle, and Kp storm depression
    cos_z = max(0.08, math.sin(math.radians(max(4.0, el_deg + 8.0))))
    fof2 = (2.8 + 0.048 * max(65.0, min(280.0, sfi))) * (0.58 + 0.42 * math.sqrt(cos_z))
    if kp >= 4.0:
        fof2 *= max(0.55, 1.0 - 0.08 * (kp - 3.0))
    muf_3000 = round(max(6.5, min(48.0, fof2 * 2.95)), 1)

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
    xray_series: list[dict[str, Any]] = []
    if isinstance(cached.get("xray"), list):
        long_rows = [r for r in cached["xray"] if isinstance(r, dict) and r.get("energy") == "0.1-0.8nm"]
        if not long_rows:
            long_rows = [r for r in cached["xray"] if isinstance(r, dict)]
        step = max(1, len(long_rows) // 48)
        for row in long_rows[::step]:
            try:
                f = float(row["flux"])
                if f > 0:
                    xray_series.append({"time": row.get("time_tag", ""), "flux": f})
            except Exception:
                continue
        if long_rows:
            try:
                xray_flux = float(long_rows[-1]["flux"])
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

    prop = _compute_hf_propagation(sfi=sfi, kp=kp, xray_flux=xray_flux, lat=lat, lon=lon)

    return {
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "sfi": round(sfi, 1),
        "sunspots": sunspot_num,
        "kp": round(kp, 2),
        "a_index": a_index,
        "xray_flux": xray_flux,
        "xray_class": xray_class,
        "xray_state": xray_state,
        "solar_wind_kms": wind_kms,
        "imf_bz_nt": bz_nt,
        "imf_bt_nt": bt_nt,
        "scales": scales,
        "kp_history": kp_history,
        "xray_series": xray_series,
        "propagation": prop,
    }
