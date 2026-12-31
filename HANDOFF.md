# HF-AI Signal Lab — Session Handoff

**Repo:** `C:\Users\Arzos\projects\hf-signal-lab` · **GitHub:** `https://github.com/Aurnix/hf-signal-lab` (`main`)
**Last updated:** 2026-12-30 (Ultimate Polish Pass)
**Launch:** `launch.bat` or `.\.venv\Scripts\python.exe app.py` (flags: `--web`, `--host 0.0.0.0`, `--port 8765`, `--server-only`)
**Test & Build:** `.\.venv\Scripts\python.exe -m pytest -v` (19/19 passing) · `cd frontend && npm run build` (0 TS errors)

---

## 1. Current State (Phase 1 Complete, Polished & Live-Verified)

Everything in Phase 1 (live weather + global/CONUS synoptic map + binary HF broadcast codec + space weather + OpenX6X00 themes + Comms/X6100 shells) is live, built into `frontend/dist/`, and verified end-to-end:

* **Backend (`backend/main.py` + `backend/providers/`):**
  * Shared FastAPI `lifespan`-managed `httpx.AsyncClient` connection pool (`max_connections=64`, `keepalive=32`).
  * **Global Synoptic Engine (`gfs_global.py` + `hrrr_conus.py` + `synoptic.py`):**
    * **NOAA GFS 0.25° GRIB2 on AWS S3** (`noaa-gfs-bdp-pds.s3.amazonaws.com`): 4 surface fields via `.idx` + HTTP `206` (~3.7 MB), decoded via `eccodes` + `numpy`, disk-cached atomically to `~/.hf-signal-lab/gfs_cache/`, supporting global viewports (`z2.0..z18`, up to `350° × 156°`), forecast scrubber hours `fhr` in `(0, 6, 12, 18, 24, 36, 48, 72)`, and `sample_gfs_point()` QTH forecast interpolation (`qth_forecast`).
    * **NOAA HRRR 3 km CONUS Mesoscale Engine (`hrrr_conus.py`):** Auto-engages non-blockingly on CONUS viewports zoomed to `z >= 7.5` (`fhr <= 18`) via AWS Open Data `.idx` + HTTP `206` (`noaa-hrrr-bdp-pds.s3.amazonaws.com`), rotating Lambert Conformal grid-relative winds to Earth coordinates, regridding to a `0.05°` regular CONUS mesh (`641×1321`), disk-caching to `~/.hf-signal-lab/hrrr_cache/`, and slicing in ~30 ms (`GET /api/hrrr/status` + `/api/health`).
    * Open-Meteo remains wired as an automatic fallback (rolling 60s coord budget + local cached-grid re-contouring on `429`).
  * **Quantized Binary HF Broadcast Codec (`wx_bundle.py`):** Real `wx_grid_v2` encoder & CRC-32 verified offline decoder (`encode_wx_grid_v2`, `decode_wx_grid_v2`, `POST /api/wx-bundle/decode`) packing Tiers 1–3 (point obs + Space WX + alerts + 48h meteogram + up to `13×17` synoptic MSLP/temp/wind scalar grid + 4 H/L centers) into `WX2Z` zlib + IEEE 802.3 CRC-32 wire frames (~0.6–1.1 KB, ~1.1–2.1 s @ Fireball MCS 6, pressure MAE < 0.1 hPa).
  * **Surface Weather & Alerts (`weather.py`):** Open-Meteo hourly/48h/7-day + Air Quality (US AQI/PM2.5) + NOAA AviationWeather live METAR/TAF (with METAR sky/wx reconciliation) + NWS Active Alerts (`api.weather.gov`) + bounded LRU/TTL stale-on-error caches.
  * **Space Weather & HF Prop (`space_weather.py`):** Live NOAA SWPC SFI, Sunspots, Planetary Kp + 72h Kp history + `kp_delta_3h`, GOES 6h X-Ray flux + `xray_peak_6h`/`xray_peak_class`, Solar Wind & IMF Bt/Bz, NOAA R/S/G scales, active `storm_alerts`, 6m/2m `vhf_status`, QTH-calibrated `MUF(3000)` + 24h `muf_24h` band-opening curve + 10-band Day/Night HF matrix.
  * **Dynamic Global Locations & Local PWS (`geocoding.py`, `pws.py`, `config_store.py`):** Universal search (city, 4/6/8-char Maidenhead, ICAO, lat/lon; auto-binds nearest METAR), atomic `save_config()` to `~/.hf-signal-lab/config.json`, plus Ecowitt/WS-2902 LAN push receiver (`POST/GET /api/pws/ecowitt`), Ambient Cloud, WU PWS, Custom JSON, and 1-click WS-2902 simulator.
  * **Themes (`themes.py`):** 6 OpenX6X00 `theme.json` packs (`signal_lab`, `ops_room`, `nerv`, `night`, `codec`, `holo`) with import/export + palette swatch preview.
* **Frontend (`frontend/src/`):**
  * Vite vendor-split bundle (`index` 342 kB, `vendor-react` 162 kB, `vendor-maplibre` 802 kB, `css` 95 kB).
  * **SynopticMap (`SynopticMap.tsx`):** Esri Dark Gray basemap (`maxZoom: 18`), RainViewer animated radar loop, auto-blended CONUS **IEM NEXRAD HD** at `z >= 6.5`, auto-upgrading **HRRR 3km MESO** badge at `z >= 7.5`, IEM GOES-IR satellite, multi-world-copy Solar Grayline, contiguous baroclinic fronts, unified screen-space collision box registry + haloed labels, click-anywhere map probe, zoom presets (`[REG] [STATE] [LOCAL] [STREET]`), collapsible floating **`[LEGEND]`**, on-map forecast watermark, **forecast-synced bottom QTH telemetry strip** during `fhr > 0`, and keyboard scrubbing (`←`/`→`/`Space`).
  * **Meteogram (`MeteogramPanel.tsx`):** `[24H] [48H] [WIND] [PRECIP] [BARO] [7DAY]`, fixed precip/temp z-order + crisp dual Y-axes, new **`[BARO]`** MSLP + `T − Td ≤ 2.5°C` Fog/Icing risk subplot, hover crosshair + click-to-pin hour delta comparison, live amber `MAP +Xh` sync marker linked to the map scrubber, single-line 7-day rows, and inline NWP model picker (`Best Match` / `GFS` / `ECMWF`).
  * **SpaceWeatherView (`SpaceWeatherView.tsx`):** Active storm/flare alert banner + live `UPDATED` age, grouped `SOLAR` / `GEOMAGNETIC` / `IONOSPHERE` KPI strip with trend arrows, **interactive SVG World Grayline & Great-Circle DX Map** (antimeridian-safe Short/Long Path arcs + click-to-set Maidenhead target), unified 3-chart console (`72h Kp` with G1/G2/G3 lines, `6h X-Ray` with C/M/X lines, **`24h QTH MUF`** opening curve), and accessible non-color-coded 10-band matrix + VHF 6m/2m Es/Aurora card.
  * **CommsView (`CommsView.tsx`):** Live HF Path propagation strip, direction/text search filter on `[Session]`/`[Packets]`, non-color semantic glyphs, separated 2-click `CLEAR LOG`, and **`[WX_V2 DECODER]`** offline receiver reconstructor with `[TX WX_V2 BIN]`, real IEEE 802.3 CRC-32 verification, **`[SIMULATE 1-BIT RF CORRUPTION]`**, and interactive **Reconstructed Synoptic Scalar Field Heatmap**!
  * **Chrome, Waterfall, Toasts & Modals (`HeaderBar.tsx`, `WaterfallStrip.tsx`, `App.tsx`, `Modals.tsx`):** 1280×800 responsive header with live feed freshness pill & model tier badge, collapsible **`[▼ COMPACT]`** VFO-synced kHz waterfall (persisted in `localStorage`), global bottom-right toast notifications, and **X6100 800×480 Simulator** with authentic **`[LCD BEZEL]`** + **`[PIXEL GRID]`** toggles, SVG weather icons, grouped readouts, sparkline crosshair, and dual `v1`/`v2` wire inspector.

---

## 2. Phase 2 Roadmap (Live Radio, Audio DSP & Fireball Integration)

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
