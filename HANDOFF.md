# HF-AI Signal Lab — Session Handoff

**Repo:** `C:\Users\Arzos\projects\hf-signal-lab` · **GitHub:** `https://github.com/Aurnix/hf-signal-lab` (`main`)
**Last updated:** 2026-12-30 (Off-Grid HF + Marine + Winlink/Saildocs + Passage Routing Pass)
**Launch:** `launch.bat` or `.\.venv\Scripts\python.exe app.py` (flags: `--web`, `--host 0.0.0.0`, `--port 8765`, `--server-only`)
**Test & Build:** `.\.venv\Scripts\python.exe -m pytest -v` (22/22 passing) · `cd frontend && npm run build` (0 TS errors)

---

## 1. Current State (Phase 1 Complete — Full Off-Grid HF, Marine & Winlink/Saildocs Workstation)

Everything in Phase 1 (live & off-grid HF weather + global/CONUS synoptic map + Marine/Buoys/Tides + Winlink/Saildocs composer + Passage Route planner + offline coastlines + space weather + OpenX6X00 themes + Comms/X6100 shells) is live, built into `frontend/dist/`, and verified end-to-end:

* **Backend (`backend/main.py` + `backend/providers/`):**
  * Shared FastAPI `lifespan`-managed `httpx.AsyncClient` connection pool (`max_connections=64`, `keepalive=32`).
  * **Global & Mesoscale Synoptic Engine (`gfs_global.py`, `hrrr_conus.py`, `synoptic.py`):**
    * **NOAA GFS 0.25° GRIB2 on AWS S3**: 4 surface fields via `.idx` + HTTP `206` (~3.7 MB), disk-cached atomically to `~/.hf-signal-lab/gfs_cache/`, supporting global viewports (`z2.0..z18`), forecast scrubber hours `(0..72)`, and `sample_gfs_point()` QTH interpolation.
    * **NOAA HRRR 3 km CONUS Mesoscale Engine (`hrrr_conus.py`)**: Auto-engages non-blockingly on CONUS viewports zoomed to `z >= 7.5` (`fhr <= 18`), rotating Lambert Conformal winds to Earth coordinates, regridding to `0.05°` (`641×1321`), disk-cached to `~/.hf-signal-lab/hrrr_cache/`.
    * Open-Meteo remains wired as automatic fallback.
  * **End-to-End Off-Grid HF Weather Mode (`wx_bundle.py`, `hf_rx_store.py`):**
    * Real quantized `wx_grid_v2` binary HF broadcast codec (`WX2Z` zlib + IEEE 802.3 CRC-32) packing point obs + Space WX + alerts + 48h meteogram + up to `13×17` synoptic scalar grid + 4 H/L centers + optional 10-byte Marine extension (`flags & 0x08`) into ~0.6–1.1 KB (~1.1–2.1 s @ Fireball MCS 6).
    * Persistent atomic HF-RX inbox (`~/.hf-signal-lab/hf_rx_store.json`, max 32 packets), `POST /api/wx-bundle/ingest`, `GET /api/hf-rx/{id}/dashboard`, `POST /api/hf-rx/simulate-peer`, and full zero-internet `DashboardPayload` reconstruction (runs marching-squares isobars, baroclinic fronts, wind barbs, and interpolated 48h curves directly from any received packet, plus auto-fallback if internet is down!).
  * **Winlink / Saildocs Composer & NOAA Catalog (`winlink_catalog.py`):**
    * Canonical Saildocs GRIB query composer + exact byte/airtime calculator (Fireball MCS 6 `4.07k` / VARA HF `2.4k` / Robust `1.2k`), 10 live/disk-cached NOAA High Seas, Offshore Waters, NHC Tropical & SWPC text products (`~/.hf-signal-lab/winlink_cache/`), and local-GFS GRIB-to-`wx_grid_v2` responder (`POST /api/winlink/grib-request`).
  * **Marine, Offshore Buoys & NOAA Tides (`marine.py`):**
    * Open-Meteo Marine (waves, primary swell, wind waves, SST, 48h hourly), live **NOAA NDBC offshore buoys** (`latest_obs.txt` + viewport map pins), **67 NOAA CO-OPS tide stations** (48h High/Low predictions), Beaufort (0–12), Douglas Sea Scale (0–9), and Dive/Small-Craft `GO / CAUTION / NO-GO` rating.
  * **Time-Aware Passage / Expedition Route Planner (`route_weather.py`):**
    * Multi-waypoint great-circle routing sampling local GFS `0..72h` at each leg's exact ETA (`POST /api/route/weather`), computing headwind/crosswind/point-of-sail, Beaufort force, hazard flags, and 5 coastal presets.
  * **Offline Vector Coastlines & Pre-Stage Manager (`offline_geo.py`):**
    * Bundled Natural Earth 50m adaptively simplified coastlines (88 closed polygons / 4,606 vertices, zero internet!) + 15° Lat/Lon Graticule (`GET /api/geo/coastlines`, `/api/geo/graticule`), Off-Grid Readiness score (`GET /api/offline/readiness`), and 1-click Pre-Stage (`POST /api/offline/prestage`).
  * **Surface Weather, Space Weather, Locations, PWS & Themes (`weather.py`, `space_weather.py`, `geocoding.py`, `pws.py`, `themes.py`):** Full METAR/TAF/NWS/AQI, SWPC storm alerts + `muf_24h` + `vhf_status`, dynamic Maidenhead/ICAO search, Ecowitt WS-2902 LAN push receiver, and 6 OpenX6X00 themes.
* **Frontend (`frontend/src/`):**
  * Vite vendor-split bundle (`index` 488 kB, `vendor-react` 166 kB, `vendor-maplibre` 802 kB, `css` 105 kB) wrapped in a fault-tolerant `ErrorBoundary`.
  * **SynopticMap (`SynopticMap.tsx`):** Esri Dark Gray + zero-internet **`[Offline]`** vector coastlines & graticule, RainViewer + CONUS **IEM NEXRAD HD** + auto-upgrading **HRRR 3km MESO**, **`[Buoys]`** live NDBC diamond markers, **`[HF-RX]`** amateur HF station pins with 1-click load, interactive **`[ROUTE]`** Passage Planner drawer + **`[PACK ROUTE WX_V2]`**, Off-Grid HF-RX mode lock, collapsible **`[LEGEND]`**, forecast-synced bottom strip, and `←/→/Space` scrubbing.
  * **Meteogram (`MeteogramPanel.tsx`):** `[24H] [48H] [WIND] [PRECIP] [BARO] [7DAY] [MARINE]` (new 48h Wave/Swell/Period + NOAA High/Low Tide chart), `MAP +Xh` sync line, click-to-pin delta, and `HF-RX` source indicator.
  * **WeatherView & App (`WeatherView.tsx`, `App.tsx`, `OfflineFieldModal.tsx`, `HeaderBar.tsx`):** Full-width **Off-Grid HF-RX Mode Banner** (`[SWITCH PACKET]` / `[RETURN TO LIVE INTERNET]`), left-rail **`[HF-RX]`** packet switcher tab, right-rail **Marine · Buoys · Tides** card, **Barometric Rapid-Drop Storm Alarm** (`<= -3.0` / `-6.0 hPa/3h`), **`[OFF-GRID]`** (`O` hotkey) Field Readiness & Pre-Stage Manager modal with `.wx2` import/export & remote peer simulator, collapsible VFO-synced kHz waterfall, and global toast stack.
  * **CommsView (`CommsView.tsx`):** **`[WX_V2 DECODER]`** with 1-click **`[INGEST & LOAD INTO WEATHER STATION]`**, paste/`.wx2` import, 5 remote HF peer simulators, 1-bit RF corruption CRC-32 test, reconstructed synoptic heatmap, AND **`[WINLINK / SAILDOCS]`** GRIB request composer + 10-product NOAA marine/tropical/SWPC text catalog.
  * **SpaceWeatherView & Modals (`SpaceWeatherView.tsx`, `Modals.tsx`):** Interactive SVG World Grayline & Great-Circle DX Map, 3-chart console (`72h Kp`, `6h X-Ray`, `24h MUF`), accessible 10-band + VHF matrix, and authentic **X6100 800×480 `[LCD BEZEL]` + `[PIXEL GRID]`** simulator.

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
