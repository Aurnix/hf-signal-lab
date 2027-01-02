# Skywave

Skywave is a desktop workstation for local weather, HF propagation, off-grid forecasts and simulated communications. It continues HF Signal Lab on the same station files in `~/.hf-signal-lab` and the same packet formats. See [Local storage](#local-storage) for browser profiles and notebook upgrades.

## 2.7 kHz HF bench

Run `python app.py --hf-bench --web` to open the standalone [Fireball bench and field log](HF_BENCH.md) on port 8768. From the workstation or focused desk, press **K** and search **HF WAV**. Compare four waveforms, time a sustained transfer, inspect a return window, check the audio passband and recover missing data from a second recording. The local bench requires the matching Fireball modem. It never plays audio, keys a transmitter or changes the mailbox.

## Mail & Channels

Open **Mail (5)** and **Channels (6)** to use [Fireball Network](NETWORK.md). Queue callsign mail, chat in threads, send a photo preview, carry a file between stations and collect delivery receipts without a Winlink account. Open **K → Trusted IP mailbox** for a one-time exchange or an optional 15-minute live link with an approved node.

With the app installed, run `.\launch.bat --network-lab --web` to try two disposable stations and a local practice node. Run `.\launch.bat --mail --web` for a focused window using your saved stations. [The messaging guide](NETWORK.md) includes a smaller installation, transfer limits, radio simulation setup and the first contact exercise. [Saved email](MAIL_BRIDGE.md) and [IP mailbox setup](MAILBOX_NODES.md) are optional.

## Start on Windows

Use Python 3.11 or later. From a fresh checkout, build the frontend with Node 22.18+ or 24. The downloadable Skywave archive includes the production frontend so you can skip the Node step.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
# Source checkouts only
npm.cmd --prefix frontend ci
npm.cmd --prefix frontend run build
# With the frontend built, open the browser
.\launch.bat --web
```

For the native WebView2 window run `.\launch.bat`. For a local server use `.\launch.bat --server-only --host 127.0.0.1 --port 18767`. See [CODEX_HANDOFF.md](CODEX_HANDOFF.md) for tests, Fireball setup and Winlink workflows.

## Local storage

- The native Windows app uses separate browser profiles under `~/.hf-signal-lab/webview/` for `station`, `mail` and `hf-bench`. WebView2 offers Save As for downloads. With `--web`, your browser handles storage and downloads. Browser data belongs to the current profile, host and port.
- Run `.\launch.bat --private` for a temporary embedded browser profile. Native practice uses one automatically. This leaves ordinary station files, mail, backend caches and saved downloads in place.
- Each browser origin shares one DX notebook across station callsigns. The first successful edit copies the existing v1 book into v2, including the edit. Older builds keep using v1. Later edits to those two copies stay separate. Save important notes before clearing browser data.

## Compare Dispatch bulletins

Press **K**, search for **Bulletin reader** and choose **Try example** to compare two fictional issues offline. Select a change to see it in context, or use **Next change**. **Latest** and **Previous** show the full, unmodified texts. Copy and Pop out use the displayed original, or the latest one while comparing.

For a real bulletin, select a NOAA catalog product. Under **Compare**, select an available section or zone and choose **Star section**. A star in the catalog identifies the product. **Refresh** after the next update. The reader keeps the last two distinct copies and one star per product in this browser. A failed refresh keeps the last available text. A storage warning means changes may last only for this session.

The comparison ignores rewrapping and separates recognized timestamps from changes to the text. It can flag missing or repeated headings. The displayed times are retrieval times in UTC. Check coverage, issue times and validity in the originals.

## Explore Skywave

- **Weather → Overview** shows conditions, alerts, the age of each source and 12 or 24 hours of forecast highlights. Select a highlight to jump to its hour. Switch to **Easy mode** or **Full controls** for the map. On the detailed forecast chart, use arrow keys, Space to pin and Esc to release.
- **Weather → Route** lets you choose when to depart and compare each estimated arrival with the nearest available forecast time. Check for missing legs and gaps. The result samples model winds only.
- **Briefing → Draft from briefing** previews the text for the selected station. If conditions change, choose **Review latest**. **Open draft in Mail** starts a separate unsent draft with a blank recipient. The Mail overview surfaces unread items, messages needing attention, drafts and queued mail.
- **Briefing (B)** shows the source, condition changes, storm signals and coverage for 6 to 48 hours. Select a trend and scrub the chart. Ask built-in questions offline. Under Cached forecasts and space weather, read the selected GFS cycle at the station from disk. A packet briefing uses the packet’s own readings.
- **Optional local AI** uses an existing [Ollama](https://docs.ollama.com/api/generate) service on 127.0.0.1:11434. Choose Find local models, select an installed model, then ask a question. Skywave sends the question and briefing snapshot to that local service. It does not install models or execute generated instructions. Verify outputs against observations and official advisories.
- **Weather → History** opens 24 completed UTC hours of [AviationWeather](https://aviationweather.gov/data/api/) airport observations for up to five stations. The map shows the latest report per hour. Forward playback skips elapsed model leads. Analysis exits replay. The last four locations can be replayed from browser storage. Historical radar imagery is outside this view.
- **Space → Band planner** compares ten HF bands over 24 hours for the chosen destination. Compare short and long paths or change the solar flux and Kp scenario, then save a UTC plan to the DX notebook. Scores are relative estimates under fixed inputs. They do not predict contact probability.
- **Space → DX notebook** lets you select a saved plan and **Record attempt**. Choose Heard, No reception or Skipped. Skipped entries remain in the log and do not count as attempts.
- **Dispatch → Smart fit** compares centered areas in 5% increments, supported resolutions and subsets of selected times against estimated reply capacity. Balanced favors coverage and timing. Choose a hard constraint to retain the entire area, current detail or every hour. All fields stay selected. Review a crop before applying it. Restore area undoes the change. The fixed local WX2 preview and Saildocs GRIB reply are different products.
- **Radio → Read radio** requests one [Hamlib rigctld](https://manpages.debian.org/testing/libhamlib-utils/rigctld.1.en.html) snapshot over 127.0.0.1:4532 in default mode. Use the production UI on localhost. Only frequency, mode with passband and signal relative to S9 are queried. No automatic polling, tuning or PTT. The simulator and waterfall remain independent.
- **Settings** contains locations, PWS, units, themes and the X6100 preview. Confirm the current location result with **Add & set Home**. Turn off **Single-key shortcuts** in Settings or the focused Mail window's Station tools. F1 for help and Esc remain available.

## Fireball session timing

To try a short transfer, open **Dispatch → Fireball → Direct packet**, choose **Variable burst**, then **Try short example → Compare with Full slots**. Fireball sends the same synthetic WX2 twice on a simulated channel. It shortens the final data slot from 19 blocks to as few as four, saving 50 ms per block. Nearly full packets may save nothing. The example stays out of the airtime planner.

The final-slot meter predicts the spare bytes and the next smaller packet size that saves airtime. At +20 dB, for example, 935 bytes use 18 blocks and 936 bytes use all 19. Each measured result records the actual blocks sent across attempts. A compatible Fireball build must support `loopback --packet --variable-burst --json` for the new mode. Older Direct installations can use Full slots.

Choose **Combined burst → Compare with Variable** to test a shared header and data waveform. This requires Fireball's `--combined-burst` option. The two runs use the same pinned bytes and MCS. Sharing the preamble saves about 272 ms per combined attempt, even for a full slot. Both runs still include the receipt and simulated turnaround. Compare total times when retries differ.

Choose **Fireball → Try 1 second → Compare with Combined** to send a synthetic 64-byte WX2 through two offline loopbacks. The example uses +20 dB, a compact 150 ms receipt and 350 ms of hypothetical radio switching time. At that setting a successful first exchange takes about 917 ms. At the default 550 ms it takes 1,117 ms. **Restore setup** brings back the prior packet and settings. Custom turnaround and example runs stay out of the planner. The paired comparison requires Fireball with `--compact-receipt` and `--turnaround-ms`.

### Faster access and local mail

Press **K** outside an editor or use the search icon to find tools from any workspace. Search for **email**, **reply** or **Fireball**. Arrow keys select a result, Enter opens it and Esc closes search.

- **Write an email** opens a native, autosaved station draft. Try Check-in, Weather or Supplies. Next blank finds a missing field. Use **Queue message** to move it to Outbox, then **Exchange** to transfer it. **Comms → Winlink draft** still provides a separate tab-local template editor.
- **Read or reply to saved mail** opens up to 24 local B2F messages (8 MiB each, 24 MiB total). Search sender, subject, body or attachment names. Filter by attachments, GRIB or reply drafts. Verify the suggested recipient and choose whether to quote an excerpt. Closing and clearing the reader removes its messages and temporary replies.
- Copy individual fields or download a template for review in Winlink Express. The Winlink tools exchange files only. Fireball transfers callsign mail independently. Skywave has no SMTP or Winlink CMS connection.

Open **Dispatch → Fireball** to pin a WX2 packet and test it on a simulated 2.4 kHz channel. **Auto** estimates a burst size from the packet length and SNR. A longer burst reduces acknowledgement traffic but padding can cost more on short messages. Choose **Raw bytes** for previously compressed files. At +20 dB you can try **Fixed MCS 10** to compare against Fireball’s physical-layer benchmark. Adaptive remains the default.

**Connected → Compare controls** runs Standard and Fast on the same pinned bytes with the same settings. Fast requires a Fireball build that supports `loopback --fast-control --json`. Stock v0.2 supports the Standard run and may show an estimated breakdown when the older timing model matches.

**Direct packet → Compare with Fast connected** measures how much airtime setup and disconnect cost on one short WX2 transfer. Both runs use identical raw bytes, SNR, fixed MCS and burst size. Direct sends the header and up to five subframes together, then verifies a receipt. It requires `loopback --packet --json` and runs only in simulation. Larger files need Connected. For setup see [CODEX_HANDOFF.md](CODEX_HANDOFF.md). Trial history exports the last 20 local passes as CSV without packet contents.

The data-only rate counts wire bits over data bursts, including padding and retries. The planner uses application bits over the entire simulated session, including setup, replies, disconnect and turnaround. Live TNC counters never set the planner rate.

## Highlights

- **Multi-source weather engine:**
  - **Open-Meteo** hourly/48h/7-day forecasts + Air Quality (US AQI, PM2.5, Ozone) + 3-hour barometric tendency
  - **NOAA Aviation Weather (`aviationweather.gov`)** live METAR & TAF decoding (auto-binds nearest ICAO for any location on Earth)
  - **NWS Active Alerts (`api.weather.gov`)** with full bulletin inspection + WMO model fallback outside the US
- **Real-Time Interactive Synoptic Weather Map (MapLibre GL + High-DPI Met Canvas):**
  - Live [NOAA MRMS](https://mrms.ncep.noaa.gov/2D/MergedReflectivityQCComposite/) composite reflectivity for the contiguous US. Skywave checks every two minutes while running and caches up to an hour of scans in `~/.hf-signal-lab/mrms_cache`. The WebGL layer reuses each scan across zoom levels. Choose Aviation, Spectrum or High contrast in Layers or Legend. NEXRAD HD and RainViewer provide fallback coverage. GOES-IR satellite remains independent.
  - The [Sager forecaster](https://github.com/Aurnix/Sager-Weather-Forecaster) shows a 12–24 hour outlook under Surface Telemetry for locations north of 25°N. It reuses the QTH’s Open-Meteo model history. Clicking the map selects a point and fetches its history if needed. Close the inspector to restore the QTH. The [MIT-licensed lookup data](backend/providers/sager_data/LICENSE) is bundled locally.
    - Skywave uses matching hourly sea-level pressure and wind readings six hours apart, plus current sky conditions. The [Sager dial inputs](https://github.com/Aurnix/Sager-Weather-Forecaster/blob/b3920413d5dec75b3906bfd257817eadb0e16eeb/sager_cast.js) use a 45° wind shift. For the verbal pressure and cloud categories, Skywave uses thresholds of 0.68 and 1.4 hPa and 20%, 50% and 80% cloud cover, based on [openHAB’s Sager implementation](https://www.javatips.net/api/openhab1-addons-master/bundles/binding/org.openhab.binding.sagercaster/src/main/java/org/openhab/binding/sagercaster/internal/SagerWeatherCaster.java).
  - Real **Marching Squares MSLP Isobars** (2 hPa or 2 mb, about 0.06 inHg, at every zoom), detected **`H` / `L`** centers, **baroclinic thermal fronts**, and **WMO wind barbs** computed from a live 63-point regional Open-Meteo synoptic grid
  - Real-time **Solar Grayline Terminator** & color-coded regional **METAR** flight-category pins
- **Dynamic Global Locations & Local Personal Weather Stations (PWS):**
  - Search and add **any city, 4/6/8-char Maidenhead grid square, ICAO airport code, or `lat, lon`**
  - Built-in **Ecowitt / Ambient Weather WS-2902 Local Push Receiver** (`POST/GET /api/pws/ecowitt`), plus **Ambient Weather Cloud**, **Weather Underground PWS**, and **Custom HTTP JSON** sensor fusion
- **Live Space Weather & HF Propagation Lab (NOAA SWPC):**
  - Real-time SFI, Sunspots, Planetary Kp + 72h Kp history, GOES 6h X-Ray flux log-plot, Solar Wind & IMF Bz/Bt, NOAA R/S/G scales, and QTH-calibrated MUF(3000) & 10-band HF propagation matrix
- **OpenX6X00 Theme Engine + Live 800×480 On-Device Companion Simulator:**
  - Ships with `Skywave Slate`, `X6100 Ops Room`, `X6100 NERV`, `X6100 Night Vision`, `X6100 Codec`, and `X6100 Holo` — hot-swapping both UI tokens and the 60 fps waterfall colormap
  - Import any custom OpenX6X00 `theme.json` or export `signal_lab_theme.json` for `/mnt/themes/`
  - Built-in **X6100 800×480 LVGL Preview** (`F1–F5` softkeys) driven by the exact live `wx_bundle_v1` payload
- **Comms & Messaging Terminal:**
  - Station directory, live generated Weather Bulletins mailbox, packet/hex inspector, 16-QAM constellation, HARQ/LDPC timeline, and Fireball L4 RWKV compression metrics

## Launch options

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
