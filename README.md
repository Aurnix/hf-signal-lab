# HF-AI Signal Lab — Weather Station & Comms Terminal

A dark-ops desktop weather, synoptic analysis, space-weather, and HF comms workstation built around the **OpenX6X00 `theme.json`** visual language and the canonical **`wx_bundle_v1`** wire schema for future X6100 on-device parity and **Fireball (`hf-ai-modem`)** integration.

## Highlights

- **Live Multi-Source Weather Engine (Zero Fake Telemetry):**
  - **Open-Meteo** hourly/48h/7-day forecasts + Air Quality (US AQI, PM2.5, Ozone) + 3-hour barometric tendency
  - **NOAA Aviation Weather (`aviationweather.gov`)** live METAR & TAF decoding (auto-binds nearest ICAO for any location on Earth)
  - **NWS Active Alerts (`api.weather.gov`)** with full bulletin inspection + WMO model fallback outside the US
- **Real-Time Interactive Synoptic Weather Map (MapLibre GL + High-DPI Met Canvas):**
  - Live **RainViewer** animated NEXRAD radar loop (`[Loop]`) + **IEM GOES-IR** satellite clouds
  - Real **Marching Squares MSLP Isobars** (4 hPa contours), detected **`H` / `L`** centers, **baroclinic thermal fronts**, and **WMO wind barbs** computed from a live 63-point regional Open-Meteo synoptic grid
  - Real-time **Solar Grayline Terminator** & color-coded regional **METAR** flight-category pins
- **Dynamic Global Locations & Local Personal Weather Stations (PWS):**
  - Search and add **any city, 4/6/8-char Maidenhead grid square, ICAO airport code, or `lat, lon`**
  - Built-in **Ecowitt / Ambient Weather WS-2902 Local Push Receiver** (`POST/GET /api/pws/ecowitt`), plus **Ambient Weather Cloud**, **Weather Underground PWS**, and **Custom HTTP JSON** sensor fusion
- **Live Space Weather & HF Propagation Lab (NOAA SWPC):**
  - Real-time SFI, Sunspots, Planetary Kp + 72h Kp history, GOES 6h X-Ray flux log-plot, Solar Wind & IMF Bz/Bt, NOAA R/S/G scales, and QTH-calibrated MUF(3000) & 10-band HF propagation matrix
- **OpenX6X00 Theme Engine + Live 800×480 On-Device Companion Simulator:**
  - Ships with `Signal Lab Slate`, `X6100 Ops Room`, `X6100 NERV`, `X6100 Night Vision`, `X6100 Codec`, and `X6100 Holo` — hot-swapping both UI tokens and the 60 fps waterfall colormap
  - Import any custom OpenX6X00 `theme.json` or export `signal_lab_theme.json` for `/mnt/themes/`
  - Built-in **X6100 800×480 LVGL Preview** (`F1–F5` softkeys) driven by the exact live `wx_bundle_v1` payload
- **Comms & Messaging Terminal (Phase 2 Radio/Fireball Ready):**
  - Station directory, live generated Weather Bulletins mailbox, packet/hex inspector, 16-QAM constellation, HARQ/LDPC timeline, and Fireball L4 RWKV compression metrics

## Quick Start

```bash
# Run as native Windows WebView2 desktop app
.\launch.bat
# or:
.\.venv\Scripts\python.exe app.py

# Accept LAN pushes from a WS-2902 / Ecowitt console on port 8765
.\.venv\Scripts\python.exe app.py --host 0.0.0.0 --port 8765

# Open in browser instead of WebView2 window
.\.venv\Scripts\python.exe app.py --web
```

## Development

```bash
# Backend tests
.\.venv\Scripts\python.exe -m pytest -v

# Frontend build
cd frontend && npm run build
```
