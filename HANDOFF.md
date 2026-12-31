# HF-AI Signal Lab — Session Handoff

**Repo:** `C:\Users\Arzos\projects\hf-signal-lab` · **GitHub:** `https://github.com/Aurnix/hf-signal-lab` (`main`)
**Last updated:** 2026-12-30
**Launch:** `launch.bat` or `.\.venv\Scripts\python.exe app.py` (flags: `--web`, `--host 0.0.0.0`, `--port 8765`, `--server-only`)
**Test & Build:** `.\.venv\Scripts\python.exe -m pytest -v` (16/16 passing) · `cd frontend && npm run build` (0 TS errors)

---

## 1. Current State (Phase 1 Complete & Verified)

Everything in Phase 1 (live weather + synoptic map + space weather + OpenX6X00 themes + Comms/X6100 shells) is live, built into `frontend/dist/`, and visually verified end-to-end:

* **Backend (`backend/main.py` + `backend/providers/`):**
  * Shared FastAPI `lifespan`-managed `httpx.AsyncClient` connection pool (`max_connections=64`, `keepalive=32`).
  * **Global Synoptic Engine (`gfs_global.py` + `synoptic.py`):** Downloads only the 4 surface fields (`PRMSL`, `TMP 2m`, `UGRD 10m`, `VGRD 10m` — ~3.7 MB) from **NOAA GFS 0.25° GRIB2 on AWS Open Data** (`noaa-gfs-bdp-pds.s3.amazonaws.com`, zero API key, zero rate limits) via `.idx` + HTTP `206` byte-range requests, decodes via `eccodes` + `numpy` into global `721×1440` float32 arrays, disk-caches atomically to `~/.hf-signal-lab/gfs_cache/` (up to 16 `.npz` cycles/forecast hours), and slices **any viewport on Earth (`z2.0` global to `z18` street, up to `350° × 156°`) locally in 2–15 ms**.
  * **GFS Forecast Time Scrubber:** Supports `fhr` in `(0, 6, 12, 18, 24, 36, 48, 72)` via `GET /api/synoptic/viewport?...&fhr=<h>`. Open-Meteo remains wired as an automatic fallback (with rolling 60s coord budget + local cached-grid re-contouring on `429`).
  * **Surface Weather & Alerts (`weather.py`):** Open-Meteo hourly/48h/7-day + Air Quality (US AQI/PM2.5) + NOAA AviationWeather live METAR/TAF (with METAR sky/wx reconciliation) + NWS Active Alerts (`api.weather.gov`) + bounded LRU/TTL stale-on-error caches.
  * **Space Weather & HF Prop (`space_weather.py`):** Live NOAA SWPC SFI, Sunspots, Planetary Kp + 72h Kp history, GOES 6h X-Ray flux, Solar Wind & IMF Bt/Bz, NOAA R/S/G scales, QTH-calibrated `MUF(3000)` + 10-band Day/Night HF matrix.
  * **Dynamic Global Locations & Local PWS (`geocoding.py`, `pws.py`, `config_store.py`):** Universal search (city, 4/6/8-char Maidenhead, ICAO, lat/lon; auto-binds nearest METAR), atomic `save_config()` to `~/.hf-signal-lab/config.json`, plus Ecowitt/WS-2902 LAN push receiver (`POST/GET /api/pws/ecowitt`), Ambient Cloud, WU PWS, Custom JSON, and 1-click WS-2902 simulator.
  * **Themes & Wire Schema (`themes.py`, `wx_bundle.py`):** 6 OpenX6X00 `theme.json` packs (`signal_lab`, `ops_room`, `nerv`, `night`, `codec`, `holo`) with import/export, plus canonical `wx_bundle_v1` wire payload & real Fireball L4 compression/airtime estimates.
* **Frontend (`frontend/src/`):**
  * Vite vendor-split bundle (`index` 162 kB, `vendor-react` 155 kB, `vendor-maplibre` 802 kB).
  * **SynopticMap (`SynopticMap.tsx`):** Esri Dark Gray basemap (`maxZoom: 18`), RainViewer animated radar loop, auto-blended CONUS **IEM NEXRAD HD** at `z >= 6.5`, IEM GOES-IR satellite, multi-world-copy Solar Grayline, contiguous baroclinic fronts, unified screen-space collision box registry (QTH > H/L > Isobar Pills > Barbs > METARs), click-anywhere map probe, zoom presets (`[REG] [STATE] [LOCAL] [STREET]`), and **GFS Forecast Time Scrubber Bar** (`[▶ GFS FCST]` + `NOW..+72h` + `VALID` UTC stamp + auto-pause of live radar/METAR when `fhr > 0`).
  * **Meteogram (`MeteogramPanel.tsx`):** `[24H] [48H] [WIND] [PRECIP] [7DAY]`, daylight/twilight/nighttime bands, gradient fills, `niceScale()` ticks, rich hover tooltip, inline NWP model picker (`Best Match` / `GFS` / `ECMWF`).
  * **WeatherView, SpaceWeatherView, CommsView, WaterfallStrip & Modals:** 1-click nearest HF station suggestion, severity-coded NWS alerts with live countdowns, global hotkeys (`1/2/3/R/L/P/X/T/Esc`), theme-synced waterfall with click-to-lock tracking notch & Speed/Gain controls, HF Great-Circle Path & Band Advisor, live Fireball ARQ `[Packets]` frame table with IEEE 802.3 CRC-32 & TX burst animation, and **800×480 X6100 On-Device Companion Simulator** (`F1–F5` keys, 24h mini-sparkline, `wx_bundle.json` export).

---

## 2. Optional Polish & Quick Wins for Next Session

Minor cosmetic items noticed during live visual QA (all low-risk, quick to tighten):
1. **Sync bottom map strip & decode-queue metadata during `fhr > 0`:** In forecast mode (`+24h`), the map shows `+24h` GFS contours while the bottom telemetry strip still displays current METAR obs and the left decode-queue card shows the initial regional `dashboard` contour count — consider showing forecast-hour QTH interpolated GFS temp/wind/MSLP in the strip when `fhr > 0`.
2. **CONUS HRRR 3 km Mesoscale Layer (optional):** Same AWS Open Data `.idx` + HTTP `206` GRIB2 pattern (`noaa-hrrr-bdp-pds.s3.amazonaws.com`) can auto-engage for US viewports zoomed past `z8` for 3 km hyper-local wind/pressure!
3. **`wx_grid_v2` Binary HF Broadcast Codec:** Add a real quantized binary encoder/decoder in `wx_bundle.py` packing Tiers 1–3 (point obs + 48h meteogram + 13×17 synoptic scalar grid) into ~1.0–1.3 KB (~2.3 s over Fireball MCS 6) and optional 64×64 4-bit dBZ radar mosaic (~600 B), plus an offline receiver-side reconstruct demo!

---

## 3. Phase 2 Roadmap (Live Radio, Audio DSP & Fireball Integration)

All UI slots and hooks are already built and waiting for live transport wiring:
1. **Live `rigctld` Bridge (`backend/providers/rig.py`):**
   * Connect over TCP to X6100 (`10.0.0.124:4532` or configurable host/port in `config.radio`) using the Hamlib protocol (reusable reference: `C:\Users\Arzos\projects\hf-ai-modem\io\rigctld.py`).
   * Stream live VFO-A/B, mode, filter BW, S-meter/dBm, PRE/ATT/ATU state over WebSocket (`WS /ws/rig`) and wire the existing VFO steppers, RF chips, and station-directory clicks to real `F <hz>` / `M <mode> <bw>` QSY commands (with graceful fallback to `SIM` when radio is powered off).
2. **Real Audio FFT / Waterfall & HF Weather Decoders:**
   * Ingest live audio from USB rig soundcard / Windows audio device (`sounddevice` / `pyaudio` or X6100 audio stream) and push real 30 fps FFT frames over `WS /ws/waterfall` into `WaterfallStrip.tsx`.
   * Add live **WEFAX 120 LPM** image decoder (renders incoming fax charts into the center stage + Decode Queue) and **RTTY 50 Bd / NAVTEX** bulletin decoding.
3. **Fireball (`hf-ai-modem`) Live ARQ & L4 RWKV Bridge:**
   * Connect `[COMMS TERMINAL]` to `FireballTNCServer` (`127.0.0.1:8300` / `8301`) for live ARQ messaging, real L4 RWKV-INT8 compression of `wx_bundle_v1` / `wx_grid_v2`, and real constellation/EVM/HARQ/Doppler telemetry.
4. **X6100 On-Device LVGL Companion (`C:\Users\Arzos\projects\x6100-turbo`):**
   * Export `themes/signal_lab.json` to `/mnt/themes/` on the X6100 and build the matching 800×480 LVGL Weather dialog rendering `wx_bundle_v1` (previewed 1:1 in `X6100PreviewModal`).
