# improvements from astra

**HF-AI Signal Lab · Implementation brief for the next agent**  
Baseline [b3f6dc8](https://github.com/Aurnix/hf-signal-lab/tree/b3f6dc8305103105c41577ab187a74a2d5ca627f) · 31 December 2026 · Target Windows WebView2 and the local browser build

## Start here

Keep the instrument-panel character, the linked map and meteogram, the OpenX6X00 themes and the compact weather packet. The priorities are to tell the operator what the workstation knows, keep their work intact as they move between views, and give the map room when they need it.

**Branch update · 31 December 2026**

The first implementation pass covers provider health, packet handling, WX Dispatch and the Weather workspace. See [Implementation record](#implementation-record) for test results and limits. The remaining sections describe the original baseline and proposed work. Check the status table before implementing anything.

**Next review**

Start with [display units and field operation](#field-settings), then the [field workflow checks](#field-workflows) and [operator workspace checks](#operator-workspaces). Prioritize native WebView2 scaling, regional model transitions and packet isolation. Extend the health model to the remaining products.

The tasks below are a suggested sequence. Each row is a unit of review. Check the actual branch before starting a row. An item marked **planned** describes desired behavior, not current behavior. Existing tests and source take precedence over stale handoff claims. New paths and API fields are proposals unless explicitly identified as existing.

| ID | Scope | Depends on | Status at handoff |
|---|---|---|---|
| [A0](#a0) | Bound reconstructed forecasts, explain absent and partial coverage | Existing codec | Implemented, including gaps between individual readings |
| [A1](#a1) | Provider health, timestamps and outage tests | Baseline | Weather, space products, wave source and grid status implemented. Other feeds remain |
| [A2](#a2) | Missing values through charts, alerts, bulletins, radio preview and exports | A1 | Core telemetry, charts, bulletins and WX2 export updated. Audit remaining views and edge cases |
| [A3](#a3) | Operator and viewed locations, packet selection and recovery | A1 | Automatic packet takeover removed. Home, viewed location and packet return separated. Further race testing pending |
| [A4](#a4) | Separate Saildocs export from local packet production | A0 | Copy, preview, verified save and explicit load implemented |
| [B1](#b1) | Workspace lifetime and persistence | A3 | In-memory drafts, bounded session history, route inputs and selections implemented. Full viewport restore pending |
| [B2](#b2) | Responsive shell, layout presets, typography and key handling | B1 | Three presets, adjustable rails, chart split, map focus and compact waterfall implemented. Native visual checks pending |
| [B3](#b3) | Map layers, forecast time and source inspection | B2, A1 | Implemented and exercised with live GFS in the local browser. Regional transitions and native checks pending |
| [B4](#b4) | First run, documentation, offline installation and CI | Start now, finish after B2 | Planned |
| [C1](#c1) | Station history and event recorder | A1–A3 | Planned |
| [C2](#c2) | Barograph, verification and historical replay | C1 | Planned |
| [C3](#c3) | Expedition packs and route decisions | A3, A4, B3 | Planned |
| [C4](#c4) | Path-specific propagation planning | A1, B3 | Planned |
| [D1](#d1) | Rig and real spectrum, receive-first integration | B1, A1 | Planned |
| [D2](#d2) | Decoders, packet transport, optional transmit workflow | D1, A4 | Planned |
| [D3](#d3) | Advanced meteorology and device parity | B3, C1 | Planned |

## Reproduce before changing anything

Use a clean working tree, a disposable configuration directory and deterministic input. The current providers derive paths from Path.home() at import time. Set the test profile **before** Python starts. Run the following from the project root in a fresh PowerShell session. The profile override is process-local. Close that shell when done.

```powershell
git rev-parse HEAD
git status --short
# New checkout only, if the environment and frontend packages are missing
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm.cmd ci --prefix frontend
npm.cmd run build --prefix frontend

$profileRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("signal-lab-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $profileRoot | Out-Null
$env:USERPROFILE = $profileRoot
$env:HOME = $profileRoot
.\.venv\Scripts\python.exe -c "from pathlib import Path; print(Path.home())"
.\.venv\Scripts\python.exe -m pytest -q
.\.venv\Scripts\python.exe app.py --server-only --port 8765
```

In a second shell, use `npm.cmd run dev --prefix frontend` for Vite on 5173. The existing proxy sends /api and /ws to port 8765. For desktop verification stop the separate server and launch `app.py` without flags from the isolated shell. The native target starts at 1560 × 940 and permits 1180 × 740. Build the frontend again before judging the desktop distribution.

Baseline had 22 passing backend tests and a passing TypeScript check. The original review exercised FastAPI in process and server-rendered the four React workspaces with fixture responses. Browser navigation was unavailable. Recheck actual pixels, keyboard input, WebGL, resizing, pointer capture and WebView2 on a host that supports them. The visual targets below still need comparison against screenshots.

### Evidence to preserve as regression fixtures

| Exercise | Baseline observation | Expected behavior |
|---|---|---|
| Empty caches, providers unavailable, one valid frame for a different location | HTTP 200, no hourly points, null visibility, Clear Sky, VFR, 0 kt, LIVE NOMINAL, no active NWS advisories | Weather unavailable, advisory status unknown, offer the remote packet with its location |
| SWPC unreachable without cache | SFI 140, Kp 2, C1.2, model-derived band ratings | Unknown indices and no confident derived ratings |
| Import a frame with only 11 °C and 17 kt | 49 hourly rows repeating the observation | Current observation remains, zero future samples |
| Frame with +06 and +24 slots | Last value held to +48 | End at +24, distinguish received slots and interpolation |
| Load test frame from NMC-WX while local QTH is State College | Remote banner and local all-clear coexist | Label home separately and scope weather, alerts and charts to the viewed location |
| Select several hours and WAVES in Dispatch, use local action | Request passes first hour to a fixed local GFS encoder | Separate multihour request text from local single-hour output |
| Enter route, switch to Dispatch, return | View-local route state can be destroyed on unmount | Same waypoints, speed and viewport return |

Use public test fixtures or fabricated data marked **fixture**. Keep personal settings, actual station logs and provider credentials out of snapshots. Tests must not depend on the weather outside or a connected transceiver.

## A · Establish what can be trusted

<a id="a0"></a>

### A0 · Bound received forecast coverage

**Entry points** — `backend/providers/hf_rx_store.py`, `backend/providers/wx_bundle.py`, `frontend/src/components/MeteogramPanel.tsx`, `tests/test_backend.py`.

1. Preserve the original bytes, reported CRC, packet timestamp and raw decoded slots. Apply normalization only when building the display series. Keep current observations in weather.current even if no forecast exists.
2. Read explicit offsets, sort them and handle repeated hours deterministically. A +00 slot alone is a snapshot. Do not extend coverage based on array position or a malformed label. Limit this product to 48 hours. Do not move a +72h measurement to +48h.
3. With valid future slots, include the base hour and final received endpoint. Interpolate between adjacent anchors only. Use shortest-angle interpolation for wind direction. Never extend a constant tail beyond the last valid slot.
4. Show packet-specific empty text, actual coverage and the distinction between a received slot and the hourly curve. A pinned final hour must exist on the selected chart. Keep marine snapshot display independent.
5. Exercise 0, 6, 24 and 48 hours, skipped slots, malformed or repeated labels, and a full encode → ingest → dashboard round trip. Confirm existing valid frames still decode and that the surface card survives empty forecasts.

**Follow-up in A2** — Review each field independently. A temperature forecast does not imply a pressure forecast. Treat old surface-only fields and missing values separately from this horizon fix. Audit the X6100 sparkline and any consumers that assume a fixed point count.

<a id="a1"></a>

### A1 · Make feed health part of the API

**Trace** — `backend/main.py` dashboard, `backend/providers/weather.py` get_station_weather and fetch helpers, `space_weather.py`, `marine.py`, `synoptic.py`, `gfs_global.py`, `hrrr_conus.py`, `pws.py`, `frontend/src/types.ts`, `App.tsx`, `components/HeaderBar.tsx`.

The dashboard currently falls back to a packet when the station result is an exception. The station aggregator can swallow provider failures, normalize empty dictionaries and stamp the result with a fresh time. A successful HTTP response alone cannot qualify the observations.

**Proposed additive response fragment**

```json
{
  "source_mode": "internet",
  "health": {
    "surface": {
      "state": "stale",
      "origin": "METAR",
      "requested_at": "2026-12-31T05:25:00Z",
      "received_at": "2026-12-31T04:55:00Z",
      "observed_at": "2026-12-31T04:50:00Z",
      "valid_at": null,
      "expires_at": "2026-12-31T05:20:00Z",
      "reason": "provider_timeout"
    },
    "alerts": {
      "state": "unavailable",
      "origin": "NWS",
      "requested_at": "2026-12-31T05:25:00Z",
      "received_at": null,
      "observed_at": null,
      "valid_at": null,
      "expires_at": null,
      "reason": "provider_timeout"
    }
  }
}
```

Use a small shared Python type and a matching TypeScript union. Keep source mode (internet, HF packet, replay, simulation) separate from product state (fresh, stale, unavailable, unsupported). Loading belongs to the request. A refresh can run while useful stale data remains visible.

- Give surface observations, forecast, aviation, alerts, AQI, PWS, solar indices, X-ray, solar wind, marine, tides and map grids separate health records where they can fail independently. Use per-field origin when PWS overrides only some observations. Leave unsupported inland products out of degraded counts.
- Have provider adapters return the payload and timing metadata together. Cache the pair. Distinguish a validated empty result from a timeout, HTTP error, malformed body, empty upstream record or missing station. In particular, the existing NWS helper returns an empty list on several failure paths. Resolve that ambiguity before the aggregator.
- Use UTC internally. Store observation time, model initialization, forecast valid time and local retrieval time distinctly. Validate naive provider times against the documented provider timezone. Do not relabel a cached observation on retry. Permit ordinary clock skew, flag impossible future observation times and keep legitimate future forecast times.
- Define expiry policy in one table, reusing existing cache periods as a starting point. Document each choice by product cadence and test one second before, at and after expiry with a frozen clock. For a stale sample whose original age is unknown, display age unknown. Never call it fresh.
- Maintain cache isolation by station, location, model, product and time as applicable. A cached reading at QTH A cannot satisfy QTH B. Keep partial successes if another provider fails. Bound slow tasks and prevent periodic refreshes from overtaking user selection.
- In the header, show one compact summary such as **STALE · METAR 35m** or **PARTIAL · 2 unavailable**. Clicking it opens a source table with product, origin, age, valid UTC, last attempt, reason and retry. Use stable error codes plus operator-friendly text. Never display raw request URLs containing credentials.
- A failed refresh must keep its failure state after the toast disappears. Derive the header, footer, decode queue, Comms inbox, preview and status colors from one selector. A dismissed error removes the message only. Changing the theme must not reset health.

**Test plan** — Use httpx.MockTransport or monkeypatch existing provider boundaries, including background warm-up. Freeze UTC, isolate all caches, and simulate 200 with data, 200 empty, 429, timeout, malformed payload and recovery independently. Test initial failure, warm-cache failure, no matching packet, matching packet, one failed product, all providers failed and an old response arriving after a later success. Verify both raw JSON and rendered status text.

<a id="a2"></a>

### A2 · Keep unknown values unknown through every layer

1. Audit `or 0`, `?? 0`, `finiteOr`, default sky codes, assumed unlimited ceiling, guessed pressure and synthesized SWPC values. Keep numerical zero when explicitly supplied. Null and empty are distinct from calm wind, zero precipitation and Kp 0.
2. Change affected Python values and TypeScript fields together. Normalize non-finite values before JSON. Add shared formatters for missing readings, precision, units and compact age. Eliminate strings like NoneF, null%, NaN and undefined from the UI and generated messages.
3. Compute flight category only with sufficient inputs and preserve an explicit upstream category. Keep unavailable ceiling separate from reported unlimited ceiling. Unavailable alerts read **Alert feed unavailable**. A validated fresh empty result may read **No active alerts**. A packet with no alert content reads **No alerts included in packet**. Keep expired alerts in history only.
4. Remove synthetic SWPC defaults from real-data paths. Keep simulations behind an explicit mode. Gate MUF, derived band ratings, barometric warnings, marine recommendations and summary badges on their documented required inputs. Surface each withheld calculation's missing inputs. If limits or essential fields are unknown, display **Insufficient data**.
5. Audit the meteogram series builder, map contours, tooltip calculations, pinned deltas and 800 × 480 companion. Missing points break lines and areas. Do not fill them with 1013 hPa, a nominal temperature or zero. Compute wind, rain totals, extrema, troughs and exposure hours only over covered spans. Suppress totals or label partial coverage. Use sparse points or a short text summary when a chart has one usable sample.
6. In received data, infer only fields bracketed by valid anchors of that field. Do not project the base observation's humidity, pressure, visibility or dewpoint across 48 hours. Suppress unsupported tabs or explain which fields the packet carries. Use **Base 02:00Z** for the reference marker on an old packet.
7. Check `wx_bundle.py` encode, decode, build_wx_bundle and generate_wx_bulletins, plus the HF reconstruction and X6100 preview. Reuse defined missing sentinels where unambiguous. Add a golden-frame test for the existing WX2 version and flags. If the format cannot express unknown versus unlimited, withhold the ambiguous assertion and document the limitation. Any binary change belongs in a versioned compatibility proposal.
8. Test the pair **real zero vs absent** for wind, precipitation, Kp, pressure tendency and visibility. Assert no synthetic readings appear in decoded packets, bulletins or simulated transmissions. Include an old packet with fresh reception time.

**Exit check for A1–A2** — Start with a blank profile and all providers failing. The operator sees an actionable explanation, the recorded time of any retained measurement and a way to choose another source. No status, chart, packet or bulletin claims favorable conditions from missing data.

<a id="a3"></a>

### A3 · Separate home station, displayed weather and radio peer

**Existing paths** — `App.tsx` loadDashboard, handleLoadHfRxDashboard, handleExitHfRx and handleSelectLocation, `HeaderBar.tsx`, `WeatherView.tsx`, `SynopticMap.tsx`, `SpaceWeatherView.tsx`, `WxDispatchView.tsx`, `CommsView.tsx`, `Modals.tsx`, `OfflineFieldModal.tsx`, `backend/main.py` dashboard and `hf_rx_store.py`.

Use three explicit identities. **Home** is the operator's selected QTH. **Viewing** is the location owned by the committed dashboard. **Peer** is the sender, gateway or selected contact. Use the frame's coordinates for geographic positioning.

| Consumer | Identity | Example |
|---|---|---|
| Station settings, default outbound origin, local station list | Home | State College · FN10bt |
| Observation card, alerts, map center, weather time, chart, marine inspector, packet preview | Viewing | Pt. Reyes packet · CM96bo |
| DX origin and path calculations | Home by default, selectable explicitly | FROM FN10bt |
| Received station and packet metadata | Peer plus original frame QTH | NMC-WX · received 05:25Z |
| Propagation matrix and weather position | Match the data being shown | Label remote estimates with the viewed grid |
| GRIB composer | Explicit Home, Viewed area or Route choice | Changing a packet never overwrites a draft |

**State transitions**

1. Track the committed payload, requested selection and pending request token separately. Keep the prior dashboard labeled with its actual location during a pending switch. Cancel old fetches and ignore late successes and errors. Change visible values and location together on success. On failure show a retry for the requested location.
2. Make the response authoritative for active packet ID, including backend-selected fallback. Current App logic clears the ID on live success but does not always set it for an automatic packet response. Share one commit function across bootstrap, refresh, inbox load, simulator and ingest.
3. Prevent the five-minute refresh, R shortcut and model picker from silently replacing a pinned HF packet. Offer **Check internet** without changing the view. Only show **Live feeds restored** after successful validation for the requested QTH. Retain packet mode when the user tries to return and the provider is still down.
4. In the backend, replace newest-packet-only fallback with a ranked candidate list. Exclude corrupt, deleted, unsupported and simulated packets from automatic recovery. Prefer exact grid or sufficiently close point observations, then a grid covering the viewed area for spatial products, then compatible valid time, then recency. A grid covering a QTH does not make a remote point observation local. Handle bounds crossing ±180°. Surface the ranking rationale.
5. When no suitable packet exists, show the last verified observation for that QTH with age or an unavailable state. Offer **Choose remote packet** with the remote grid and source time. Keep stale or unrelated packets manually accessible. A local GFS slice and a simulated peer require persisted origin metadata separate from over-the-air RX.
6. If the active packet is removed, keep the last displayed frame labeled as removed until another source succeeds or clear to an explicit empty state. Refresh inbox counts, map pins and readiness in one operation. Add a separate delete confirmation or undo where appropriate.

**Verification** — Hold A's request, select B, complete B, then complete A. Repeat with a remote packet and a failed return to live. Verify every location-bearing element including the marine inspection title, map tooltip, alerts, X6100, local time, QTH pill and footer. Simulate refresh while HF is pinned. Verify selecting a received packet never changes saved home coordinates.

<a id="a4"></a>

### A4 · Make WX Dispatch describe exactly what it does

Trace `frontend/src/components/WxDispatchView.tsx` handleTxGribRequest and displayCmd through `frontend/src/api.ts`, `backend/main.py` winlink_grib_request and `backend/providers/winlink_catalog.py` fulfill_grib_request. The current button mentions TX, reception and loading. The local operation slices GFS at one forecast hour, ingests the frame and offers a second Load button. The estimated query accepts a broader set of fields, hours and resolution.

| Action | Visible inputs | Result |
|---|---|---|
| Copy Saildocs request | Bounds, supported resolution, hours, fields | Clipboard text with destination shown separately. No send or RX record |
| Build local WX2 | Bounds, one supported GFS forecast hour, actual available fields | Local preview with run, valid time, actual grid, bytes and CRC |
| Save to inbox | Verified local preview | One record labeled Local GFS, no fabricated frequency or SNR |
| Load in Weather | Chosen saved frame | Atomic transition per A3 |
| Send via connected transport | Future D2 only | Explicit recipient, mode and confirmation, then real transport events |

- Keep query and local preview state separate. A multi-hour request must never silently become a promise of a multi-hour local packet. Describe fixed 13 × 17 sampling separately from native GFS resolution. Show requested vs effective time if model availability changes.
- Derive previews from canonical normalized inputs. Invalidate prior estimates and disable Copy for invalid bounds. Ignore old estimates that finish after newer edits. Check empty hours, duplicates, fractional degrees, ±180° crossing, extreme latitudes and unsupported combinations. Verify external service syntax against then-current documentation before enabling export for a product.
- Display **estimated** query size and airtime separately from **encoded** bytes. Estimate using the active transport and explicitly state throughput and overhead assumptions. Provide the generated text for manual inspection. Never treat an estimate, clipboard copy or CRC as delivery.
- Preserve current clients during transition with an additive origin field and compatibility adapter. Use a shared inbox model across Dispatch, the HF-RX rail, Comms and the field modal. Never infer provenance solely from callsign.
- Test the full local path against a small deterministic GFS fixture. Spy on the adapter boundary and assert zero calls to radio, mail or external messaging during preview, copy and save. Simulate double-click, timeout, provider error, duplicate ingest and cancel.

## B · Give the operator control of the screen

<a id="b1"></a>

### B1 · Keep work across workspace changes

The App conditionally mounts each view. Local state in SynopticMap, CommsView and WxDispatchView is lost when those components unmount. Avoid keeping four full dashboards and WebGL canvases alive just to preserve a text box.

1. Start with a typed React reducer or equivalent store above the conditional tree. Define a small state slice per workspace. Keep network clients, AbortControllers, MapLibre instances, observers, DOM refs and animation handles in the mounted component. Derive visible data from a stable source ID.
2. Persist values according to the table. Use existing config for cross-session preferences and a namespaced version for per-device geometry. Do not copy entire dashboard payloads into browser storage. Bound in-memory logs. Remove duplicate copies of the inbox list.
3. On restore, validate finite values and enum names, clamp dimensions to the viewport and verify referenced station/packet IDs still exist. Migrate known older versions. Fall back to defaults if malformed. Honor the existing hf_waterfall_compact setting once when migrating.
4. Debounce durable writes. Flush completed geometry adjustments on pointer release and keyboard commit. Keep drafts in memory by default. Offer explicit local saving for sensitive drafts and route plans. Never restore a pending send or transmit state on startup.

| State | Switching tabs | Restart |
|---|---|---|
| Map camera, active layers, chart tab, scrub hour | Restore | Restore safe preferences. Revalidate time against the current run |
| Route waypoints, vessel speed, departure, last calculated result | Restore. Mark obsolete results after edits | Explicit saved routes only |
| Comms draft and selected contact | Restore per contact | Opt-in drafts only |
| Dispatch text, bounds, hours, chosen product | Restore | Optional saved templates |
| Layout, widths, scale, waterfall mode | Restore independently by preset | Persist on device |
| Live link, keying, simulation timeline, in-flight requests | Reconcile with service | Disconnected until verified |

**Verification** — Compose a draft for peer A, change to B, start a route, edit a Saildocs box and move through all four tabs ten times. Confirm drafts stay with the intended peer, camera and waypoints persist, no extra requests accumulate and only one visible waterfall loop runs. Restart with missing IDs, invalid geometry and a legacy preference.

<a id="b2"></a>

### B2 · Responsive shell and accessibility

**Design target** — At a glance the operator should be able to identify the viewed area, data source, age, current risk and radio mode. The workstation should remain dense enough for experienced operators.

**Files** — `frontend/src/styles.css`, `App.tsx`, `components/HeaderBar.tsx`, `WeatherView.tsx`, `WaterfallStrip.tsx` and each view's local layout rules. Check the minimum native window in `app.py`. Existing CSS reduces some controls to 9px or less at narrow widths. The default waterfall consumes 114px, compact 32px.

| Preset | Left | Center | Right | Waterfall |
|---|---|---|---|---|
| Standard | QTH / stations / inbox | Map above meteogram | Surface, alerts, context cards | Compact if simulated |
| Meteorologist | Collapsed rail | Expanded map with adjustable chart | Weather inspector | Hidden |
| Radio Ops | HF directory and receive controls | Selected map or decoder | Signal, queue and link | Expanded |
| Expedition | Waypoints and ETA | Offline map and route | Coverage, hazards and readiness | Compact |

**Proposed geometry. Tune after measuring with real fonts.**

- Use CSS variables for rail width, map/chart split, density and waterfall height. Start near 255px left, 290px right, 8px gaps and 60/40 map-to-chart split at 1560px. Reserve a useful center width near 680px. At narrower widths collapse the least relevant rail before shrinking labels. At 1180 × 740 keep the map, active source, clock, alert access and workspace navigation reachable together.
- At 1366 × 768 and below default the simulated waterfall to compact. If the center would fall below its budget, collapse the left rail to icons, then render the right inspector as an overlay. At browser widths below the native minimum provide a single working pane with dismissible overlays or a usable minimum-width scroll container. Never clip essential actions under body overflow.
- Keep a user's preferred widths separate from temporary effective widths. Restore preferred widths when space returns. Support drag with pointer capture, keyboard arrow adjustments, Home/End limits, double-click reset and **Reset layout**. On size changes call MapLibre resize and recompute canvas backing dimensions using device pixel ratio. Avoid repeated layout reads in animation loops.
- Put workspace navigation, viewed QTH, source/age, UTC and alerts on the primary row. Keep VFO, mode, filter and connection in the radio strip. Group PWS, units, theme import/export, X6100 preview and diagnostics in a settings menu. Keep existing shortcuts discoverable. Put processor and memory diagnostics behind a status detail affordance.
- Use theme variables for the selection, warning, critical, stale, packet and simulation states. Pair colors with text or shapes. Keep monospaced tabular figures for frequency and readings. Use a readable text face for bulletins. Try 12–13px controls at normal scale, a 14px reading option and 100/115/130% UI scaling. Allow wrapping or overflow affordances before shrinking text. Bundle licensed fonts and required notices locally or use installed fallbacks. Remove startup dependence on Google Fonts.
- Full map mode should leave one persistent source line, valid UTC, layer access, legend and a clear way back. Escape closes the topmost dialog, then map focus, then pinning. Do not steal Escape from a text editor. Bind a discoverable unused shortcut after checking existing key handlers.
- Consolidate keyboard priority. SynopticMap currently uses a capture-phase listener for arrows and Space. Skip buttons, tablists, sliders, comboboxes, editable fields, dialogs, modifier chords and already-handled events. Space on a focused button activates that button. Arrow keys on a splitter resize it. Forecast shortcuts operate only in the map context. Support visible focus, proper tab selection, dialog focus return and reduced motion.

**Acceptance walkthrough**

| Viewport or input | Check |
|---|---|
| 1920 × 1080, 1560 × 940 | Both rails usable, no wasted blank gutters, map and chart resize cleanly |
| 1366 × 768, 1280 × 800 | Compact controls remain readable, route drawer and forecast scrubber coexist |
| 1180 × 740, 125% OS scaling | No clipped SYNC, off-grid return, modal close or alert access. Record actual CSS viewport |
| 1024 × 768 browser, 130% UI setting | Overlay controls reachable by keyboard with no invisible focus targets |
| 800 × 480 device preview | Device canvas remains exactly 800 × 480 internally. Scale the outer preview to fit |
| All six shipped themes, custom theme, reduced motion | Check alert severity, packet source, disabled state, tooltip, legend and keyboard focus |

Capture before/after screenshots with the same data, time, scale and theme. Include a long place name, long callsign, multiple warnings, marine card, offline banner and no-data state. Inspect high-DPI map labels after repeated resizing.

<a id="b3"></a>

### B3 · Map and forecast workflow

- Extract the layer controls and legend first. Group radar and satellite under Imagery, pressure/fronts/wind under Analysis, station markers and buoys under Observations, grayline and packet pins under Radio. Keep route, time and current source visible. Retain quick toggles for favorite layers.
- Add named presets such as Surface, Aviation, Marine and HF. Preserve custom edits and show which layers are pending, stale, unavailable or locked by packet mode. An unavailable layer explains why and offers a recovery action. Toggling a layer should not reset the camera.
- Distinguish radar animation frame time, forecast run, valid time and observation time. Use one selected UTC instant for the map, meteogram guide and point inspector. Resolve each model against actual available hours. If a nearest frame is substituted, show requested and used times. Never move a live radar image into a future forecast without labeling the age.
- Keep inferred fronts visually distinct with a dashed symbol and explicit **Derived front** legend. Carry model, resolution, valid time, interpolation and origin in the layer inspector. Retain source attribution in offline mode.
- Introduce a click inspector for lat/lon, Maidenhead, wind, pressure, temperature, valid time and available observations. Give distinct actions to add a waypoint, save QTH or copy coordinates. Ensure a click that adds a waypoint never also moves home.
- Test switching model during rapid scrubbing, panning at the HRRR transition, stale tile refusal, antimeridian, high latitude, zoom to packet bounds, theme change and WebGL context restoration. Profile repeated movement and unmount for abandoned timers, map listeners and canvas allocation.

<a id="b4"></a>

### B4 · First run, maintenance and distribution

- Offer a skippable first-run setup for callsign, station location, timezone, units and radio mode. Start in clearly marked simulation or disconnected mode. Label sample locations. Do not silently adopt the developer's callsign as the operator's. Preserve existing profiles.
- Update README with clean install, frontend build, native/web/server modes, offline limits, packet import, reset and troubleshooting. Explain which functions are measured, modeled, simulated, receive-only or planned. Add current screenshots once verified. Check HANDOFF against actual UI and commands.
- In launch.bat give actionable diagnostics if the interpreter or built index is missing. Keep the command-line flags and existing environment usable. Test installation into a path containing spaces on a clean Windows profile.
- Split components along behaviors as work touches them. Suggested boundaries include forecast series and scale builders, packet provenance, layer controls, route editing, station controls, message sessions, dialog shell and X6100 panels. Avoid rewriting several thousand lines in one review.
- Add frontend tests for selectors and empty states, then browser smoke tests with fixture API responses. Keep a pinned lockfile. CI should run Python tests, TypeScript, production build and a small smoke matrix. Track initial bundle size and lazy-load inactive workspaces where measurement warrants it. Vite currently warns about large chunks, including MapLibre. Do not suppress the warning without measurement.

## C · Add capabilities that benefit from a common timeline

<a id="c1"></a>

### C1 · Local history and event recorder

Start with point observations and model forecasts. Add packet metadata and link events once the time model is stable. Keep existing configuration and the HF inbox authoritative during rollout.

**Suggested storage** — `backend/providers/history.py` using Python sqlite3, one database in the app data directory, versioned migrations, and an isolated temporary path for tests. Start a bounded writer queue from the FastAPI lifespan. Batch inserts in a worker so a slow disk does not block dashboard refresh. Drain on normal shutdown. If ingestion fails, expose a recorder warning and retain the live workstation. Report dropped records and never claim continuous coverage across a gap.

| Table | Important fields | Identity / query |
|---|---|---|
| stations | station_key, source_id, name, lat, lon, elevation_m, timezone | Stable ID with snapshot coordinates so editing home does not relocate old observations |
| observations | station_key, source, metric, observed_utc, available_utc, raw_value, normalized_value, unit, quality, calibration_id | Deduplicate repeat fetches of the same measurement. Preserve revisions |
| forecast_points | station_key, model, run_utc, available_utc, valid_utc, metric, value, unit, quality | Index (station_key, metric, valid_utc, run_utc) |
| packet_events | packet_id, origin, source_grid, generated_utc, received_utc, wire_bytes, crc, coverage_end_utc | Compare by stable packet identity and time. Include source and generation time in comparisons |
| events | occurred_utc, available_utc, kind, station_key, source, small structured detail | Timeline for alarms, source changes, receiver and cache events |
| calibration | id, station_key, metric, effective_utc, offset, reference, operator_note | Never rewrite raw sensor values |

- Store instants consistently as UTC integers or timezone-aware strings with one representation per column. Keep quantities in documented canonical units. Convert for display only. Do not write every UI tick or every dashboard GET. Insert when a new upstream sample or revision is accepted.
- Provide range queries with station, from/to UTC, series selections, as-of time and a point limit. Use half-open intervals, parameterized statements and bounded pagination. Return min/max envelopes when decimating long ranges so short drops remain visible. Exports should include UTC, units, quality, model run and source.
- Default to local-only observation recording with a visible enable/disable control and documented retention. Keep message text, credentials and raw audio out of the recorder by default. Offer size reporting, export and an explicit scoped purge. Record the retention choice as a preference. Do not remove existing inbox contents when pruning history.
- Test duplicate ingestion, station rename, amended reports, out-of-order time, concurrent readers, migration from a previous schema, disk failure, clean shutdown, interrupted writes, restart and a query spanning a daylight-saving transition. Use a seeded multi-month fixture to measure query latency, database size and chart render cost.

<a id="c2"></a>

### C2 · Barograph, forecast verification and replay

**Deliver in three increments**

1. **Barograph.** Add a Historical tab beside forecast BARO. Offer 1/3/6/12/24h tendencies, configurable chart span and raw versus smoothed traces. Display station pressure and sea-level pressure as distinct metrics with explicit units. Allow an operator-entered calibration offset with its time and reference. Never apply a correction twice. Keep raw readings available in hover details.
2. **Verification.** Overlay forecasts from selected archived runs with subsequent observations for the same location, pressure basis and valid time. Display sample count, mean error (forecast minus observation), mean absolute error and optional RMSE by lead time. Exclude missing or incompatible samples and disclose time-matching tolerance. Compare models on a common sample set. Do not substitute a newer model run for a missed historical one.
3. **Replay.** Implement a shared UTC cursor with pause, step, speed and Return to live. Filter by both physical time and what was available to the operator at that time. For an as-of cursor allow forecast valid times later than the cursor only if the forecast had already arrived. Show the selected historical instant persistently. Keep live ingestion running separately. Disable actions that could send, tune or acknowledge a current alarm from replay.

**Calculation examples**

- With 1016.2 hPa at 09:00Z and 1012.7 at 12:00Z, display −3.5 hPa/3h. If the actual baseline falls outside the agreed sampling tolerance, show insufficient history. Define minimum coverage before smoothing. Keep alarm decisions on the explicitly selected raw or validated series.
- For equal three-hour spans of −1.0 followed by −3.5 hPa, the change in tendency is −2.5 hPa per three-hour interval. If reporting acceleration in hPa/h², divide the second difference by the squared interval in hours. Label the quantity precisely.
- Forecasts 1010 and 1015 against observations 1012 and 1014 give mean error −0.5 hPa and MAE 1.5 hPa. A missing third observation does not change the denominator.
- A report observed at 10:00Z and received at 10:12Z cannot appear in an as-known replay at 10:05Z. A 06Z model run received at 10:20Z is likewise unavailable at that cursor.
- Preserve existing rapid-drop alarm behavior until covered by tests. Add station-specific thresholds, hysteresis, deduplication, acknowledge, expiry and reset. A missing or replayed sample cannot clear an active live alarm. Test crossing each threshold in both directions and restarting during an active alarm.

<a id="c3"></a>

### C3 · Expedition pack and passage planner

Build on `offline_geo.py`, `route_weather.py`, the existing Route drawer, pre-stage workflow and WX Dispatch. Keep the underlying model's spatial and time limits visible.

1. Accept GPX waypoints and routes with an import preview, point count and coordinate validation. Preserve point order, names and precision. Distinguish route points from dense track samples. Offer simplification with maximum deviation displayed before applying it. Export GPX with a round-trip test. Keep the original plan intact on import errors.
2. Add departure UTC and local time with explicit offset, vessel speed and optional per-leg overrides. Compute cumulative elapsed time from leg distances and speed. Use true route position and departure when selecting model valid times. Resolve against model initialization and available frames, not simply elapsed hours since departure.
3. Show on each waypoint the ETA, requested time, effective forecast time, model run and fallback age. Flag an unforecast leg as **Outside coverage**. Do not extend the final forecast to the end of a longer voyage. If only f000 is cached, mark the remaining legs unsupported or show a clearly labeled persistence scenario.
4. Add a distance/time strip with wind direction, headwind, crosswind, waves where available, and user-defined limits. Show missing wave data as a gap. Compare proposed departure windows against the same route and model run with a per-window coverage fraction. Do not rank an unobserved window above a fully covered one simply because it has fewer recorded exceedances.
5. Add **Prepare this route offline** with a manifest of required model runs, forecast hours, region, layers, bulletin products, sizes and expiry. Use existing caches, show missing cells, allow cancellation and resume. Verify cached items are readable before showing ready. Include forecast validity along the route, not just a global readiness percentage.
6. Differentiate **Pack route area at one time** from a future multi-time passage forecast. App currently sends fhr 0 for a route box. Offer a list of required times, preview actual packet count and estimated cost, then generate separate compatible frames. Avoid changing WX2 in place.
7. Add a packet comparison view for matching bounds, grid and valid time. Highlight age, pressure, temperature and wind changes. For future delta transfers specify base identity, version, recovery from missing bases and periodic complete frames before implementing. Always preserve a full-frame path.

**Fixtures** — Short coastal passage, multiple legs, departure near midnight, date-line crossing, high latitude, zero or invalid speed, repeated waypoint, ETA beyond the last run, cached f000 only, interrupted pre-stage and fully disconnected restart. Verify route edits invalidate a prior computed recommendation and its manifest.

<a id="c4"></a>

### C4 · Path planning and propagation

- In Space & Prop, allow Home → destination selection from a saved station, grid or coordinates. Use the existing Maidenhead and great-circle helpers. A callsign without a validated location should prompt for a grid. Display coordinate precision and approximate grid center when appropriate.
- Show short- and long-path distance and initial bearing, daylight along the path and grayline windows. Handle coincident and antipodal points where a unique bearing cannot be provided. Use UTC as the shared axis. Let the user pin a destination or compare several saved paths.
- Add a 24-hour matrix of band by UTC time with focusable cells and text equivalents. Clearly identify a heuristic estimate, calculation inputs and their ages. Do not label the current local MUF(3000) curve as an end-to-end path prediction. Keep recommendations unavailable when required inputs are absent. Provide the model and assumptions in a detail view.
- Add optional observed spot overlays only after obtaining a suitable data source. Distinguish transmitter, receiver, band, mode, time, distance and sample count. Display lack of reports separately from evidence of poor propagation. Limit refresh rate and cache by geographic/time query. Keep saved paths useful offline.
- Verify short/long geometry, location swap, date-line wrap, polar daylight, seasonal changes, missing solar values, zero Kp, offline cached inputs and keyboard navigation. Path planning never triggers radio tuning without a separate action.

## D · Integrate hardware and richer analysis incrementally

<a id="d1"></a>

### D1 · Rig and spectrum

Keep the existing simulation selectable and visibly distinct. Introduce a read-only provider interface, a simulated implementation and a Hamlib-backed implementation after checking the target rig's actual supported commands. Keep transport lifecycle in the backend, independent of which React view is mounted.

- Add explicit disconnected, connecting, connected, stale, fault and simulation states. Publish timestamped snapshots and sequence numbers through the future rig stream. Reconnect with bounded backoff. A lost connection marks the last measurement stale. Do not silently resume animated SIM data under a real rig label.
- Replace derived S-meter, SNR, VFO, mode, filter and PRE/ATT/ATU values only when the bridge reports them. Disable unsupported controls. Add deliberate tuning separately from passive station selection. Require confirmed rig state or readback before treating requested changes as effective. Never restore a key-down command across reconnect.
- Provide audio input selection with a level meter, sample rate and clipping indicator. Keep device capture off until selected. Separate capture, FFT computation and rendering with bounded queues. Drop obsolete display frames before allowing the UI to lag. Label relative levels until calibrated. Keep the waterfall's frequency axis consistent with tuning and sideband.
- Test recorded or synthesized single-tone fixtures, dual tones, silence, clipping, sample-rate mismatch, device disconnect, invalid responses, delayed state, duplicate sequences and connection recovery. Measure CPU with the waterfall expanded, compact, hidden and with the tab backgrounded. Hardware-specific behavior needs a real-device pass before being called verified.

<a id="d2"></a>

### D2 · Decoders, reception schedule and messaging

1. Begin with file-fed, receive-only WEFAX. Track station, nominal frequency, tuning offset, start time, line rate, synchronization and slant correction. Store partial images distinctly from complete receptions. Add manual alignment and export. Verify against reference recordings the project is allowed to use.
2. Add RTTY and NAVTEX as independent decoders with documented profiles. Retain the raw received text and parsing warnings. Link each decoded bulletin to frequency, mode, source and receive time. Use the common event recorder for the reception log.
3. Add a UTC station schedule with source and last update. Detect conflicts between overlapping windows on one rig. A reminder may prompt the operator. Tuning or recording requires a distinct enabled action. Keep schedule estimates separate from confirmed reception.
4. Wire the Fireball adapter behind a transport interface. Define queued, accepted by modem, sent, acknowledged, failed, cancelled and unknown outcomes. Reconcile acknowledgments by message identity. A lost acknowledgment must not cause automatic duplicate transmission. Keep simulated, estimated and measured bitrate, compression and link quality separate.
5. For live transmit, give the operator an explicit preview of destination, mode, frequency, payload and current radio state. Never auto-send on boot, replay, retry after an ambiguous result or switching views. Use a loopback test transport for CI. No on-air operation is required to complete the earlier releases.

<a id="d3"></a>

### D3 · Meteorology and device parity

| Product | First usable increment | Evidence before release |
|---|---|---|
| Model comparison | Same field, units, location and valid UTC for two models, side by side | Confirm differences on known grids, mark missing overlap, show run age |
| Pressure change | Matched 3h and 6h field differences | Constant field returns zero, missing cells masked, no mixed pressure bases |
| Upper air | One pressure level per release, start with 500 hPa height or 850 hPa wind and temperature | Explicit level metadata, units, orientation and below-ground handling |
| Severe-weather diagnostics | Provider-derived CAPE, CIN and shear with definitions | Verify parcel and vertical layer, handle missing vertical profiles |
| Soundings and sections | Select map point or transect, show time, terrain and source | No synthetic profile from surface-only data, validate reference columns |
| X6100 parity | Golden WX2 fixtures, layout fit and theme token mapping | Desktop and device agree on units, unknown values, age, clipping and CRC result |

Add upper-air fields only after the provider exposes them. The present surface snapshot cannot supply a vertical sounding. Keep expensive products optional, account for cache space and bandwidth, and make offline availability discoverable.

## Release checks and reporting

**Suggested delivery order**

- **Beta 2** — A0–A4 with fault fixtures, truthful status and explicit local actions. Start B4 setup instructions immediately.
- **Beta 3** — B1–B4, keyboard and layout passes, saved presets, documentation and screenshots.
- **1.1** — C1 and C2 with retention, calibration, history and replay isolation.
- **1.2** — D1 and receive-only D2 increments using a local fixture rig first.
- **1.3** — C3, C4 and verified transport increments as the necessary data and hardware become available.
- **1.4** — D3 products individually, with measured data costs and parity evidence.

These are planning labels. Do not change application versions or advertise unimplemented features based on this document.

**Required evidence for the affected scope of each change**

- [ ] Record base commit, feature ID, why the behavior matters and relevant current branch differences.
- [ ] Include a failing regression or reproducible before case and a passing after case. Run the existing backend suite plus the production frontend build where applicable.
- [ ] Exercise cold start, warm cache, failure, partial data and recovery. Include true zeros and absent values.
- [ ] Cover live, pinned HF, simulated and disconnected modes where affected. Include an unrelated packet and an old receipt.
- [ ] Confirm original WX2 fixture bytes, CRC and previous decoder compatibility whenever touching encoding. Keep original stored packets readable.
- [ ] For UI work, attach representative screenshots and interaction results or identify exactly which checks remain unverified. Verify keyboard-only operation and one narrow native size.
- [ ] Confirm no accidental profile writes, auto-transmits, unrelated generated files or new external dependency on startup.
- [ ] For persistence changes, document version migration, recovery from corrupt data and rollback. Preserve existing settings, history and inbox on rollback.
- [ ] Summarize remaining limitations. Update this table, README and HANDOFF only to reflect delivered behavior.

**Suggested implementation report**

```text
Work item and base
Operator-visible change
Files and interface changes
Regression reproduced
Tests and build results
Manual checks and viewport sizes
Limits and unverified behavior
Migration and rollback
Next smallest independent change
```

### First patch record

[44830b7](https://github.com/Aurnix/hf-signal-lab/commit/44830b7803bee37ac3a594d9d85e57230a7b1042) implements the A0 horizon fix and adds 12 regression cases in tests/test_hf_forecast.py. It rejects unusable offsets and empty slots for the display, keeps the last usable duplicate, preserves UTC minutes and includes the final received hour. A frame with no usable future slots retains current conditions with an empty hourly list. The meteogram labels snapshots, shows the packet horizon and explains missing products. The model selector is hidden while viewing a packet. The wire codec and saved frame format are unchanged.

Verification included 34 passing Python tests, TypeScript plus the Vite production build, and a server-rendered Weather view with snapshot, +6h, +24h and +48h fixtures. Vite warned about chunk size and the test suite emitted a TestClient deprecation warning. Native rendering, pointer interactions, live providers, actual RF and device behavior remain unverified. The follow-up work below addresses the provider and workspace issues identified after that patch.

## Implementation record

[Provider health](https://github.com/Aurnix/hf-signal-lab/commit/c5d58af477abc2b47e7b62b6e18420209644bf15) · [Data checks and local packet preview](https://github.com/Aurnix/hf-signal-lab/commit/c30ac56f27808d75d3020d9bb15d0a1aa7a779d5) · [Workspace and Dispatch](https://github.com/Aurnix/hf-signal-lab/commit/cb3aef8da3ac06b4537df94c81c331e6dc56a0dd)

### What changed

- Open the feed status button in the top bar to inspect each product's retrieval time, observation time when known, and current status. Weather, aviation, NWS alerts, air quality, SWPC products and waves have separate data where available. A cached response retains its original age. The dashboard schedules a new request around product expiry and pauses automatic refresh for a selected packet.
- A verified empty NWS response can show clear. An outage, unsupported location, expired response or packet without coverage cannot. A missing wave, surface wind or advisory input precludes a favorable marine rating. The existing favorable test now supplies an explicit empty alert list and separately asserts the missing-coverage behavior.
- WX2 keeps its existing wire format. The dashboard suppresses binary generation without a fresh surface and omits expired contributing products when building a new frame. Interpolation requires both endpoints for the individual field. The simpler partial chart breaks the line at gaps and has a keyboard-operable hour control. A missing measurement is distinct from a measured zero.
- Select a packet explicitly from the inbox. Returning to the live dashboard requires fresh surface data. Imports, local weather, local GFS and simulations have separate origin labels. Older records remain readable. Origin labels describe the workflow used to store the packet.
- In Dispatch, copy a Saildocs query or preview a local GFS packet for one forecast hour. Saving rechecks the encoded bytes. A different model run that changes the bytes returns HTTP 409 and requires another preview. Load the saved packet separately. The route shortcut still directly saves a single f00 area snapshot.
- Weather offers Standard, Forecast and Radio layouts. Drag a divider, focus it and use the arrows, or double-click it to reset. Home and End reach its limits. M temporarily hides the side panels, meteogram and waterfall. The Standard preset automatically hides the directory below 1320 px. Use Directory to bring it back.
- Layout preferences use `hf-signal-lab.weather-layout.v1` in local storage. Existing waterfall preferences carry forward. Reset layout restores the standard geometry. Comms drafts are separated by peer. The bounded message and frame lists, selected views, route inputs and Dispatch coordinates last for the window session. Closing or reloading the app clears that working state. Recompute a route after returning to the map. WebGL instances and pending requests stay with their mounted view.

### Checks performed

In an isolated working copy and profile, 49 Python tests passed with `python -m pytest -q`. From `frontend`, seven selector and geometry tests passed with `npm test` on Node 24, and `npm run build` completed TypeScript and Vite. The frontend tests use Node's TypeScript stripping support. The backend fixtures cover provider failure, partial recovery, stale SWPC observations, missing wind direction, stale waves, exact preview matching, duplicate saves and explicit packet selection. The storm test now dates its simulated observations relative to the test clock.

A separate local React server-render check exercised Weather, Comms, Space and Dispatch with three FastAPI fixtures each. The cases were disconnected, partial with valid zero readings, and a selected packet. All twelve rendered without exceptions or visible NaN, Infinity or undefined strings. Arithmetic checks covered 1180, 1280, 1320, 1366, 1560 and 1920 px wide layouts. Vite warned about the application and MapLibre chunk sizes. FastAPI TestClient emitted an httpx deprecation warning.

### Follow-up checks from the first pass

1. At 1180×740 and 1366×768 with Windows scaling, inspect the header, dashboard rails, forecast tabs and Dispatch controls. Repeat at 1560×940 and 1920×1080. Confirm the map canvas follows divider drags and reset, and that the overlay does not drift when toggling M.
2. Open Feed Status. Check Tab, Escape and focus restoration. Verify that Space on a focused button and arrows on a divider or range control leave forecast playback alone.
3. Type drafts for two peers. Switch workspaces and back. Check each draft, the frame sequence, a cleared log and a route edit during a pending calculation. Check that compute results from the previous route stay hidden.
4. Confirm live provider payloads and cached GFS behavior on a connected machine. Exercise a model update between preview and save. Inspect an imported WX2 file and a locally created packet in the device preview.
5. Recheck rapid location changes, adding or deleting a QTH while viewing a packet, and a failed return to live data. Extend independent age checks to ancillary products such as TAF, tides, radar and satellite imagery.

The first pass left interactive browser and WebView2 behavior, Windows scaling, live endpoints, hardware and over-the-air transport unverified. The B3 record below covers subsequent browser checks. No new RF transport or background recording was introduced.

### B3 implementation and live checks · 31 December 2026

- The map has a compact toolbar and a separate forecast timeline. Step with the arrows, play model frames or choose Analysis to resume live layers. Hover over a lead for the time on the displayed run and cache hints. Radar playback has its own timestamp and control. RainViewer history requires a past frame within 30 minutes. The application cannot independently date the pixels in a provider's latest-only tiles.
- Open Layers to toggle grouped controls, pin up to three shortcuts, or choose Surface, Aviation, Marine or HF. Custom restores the most recent manual selection. Pins and the custom backup last for the workspace session. Layer flags still use the existing configuration store. Disabled controls explain packet, offline base and forecast restrictions.
- Pin a row or a chart point and choose Show on map or Nearest frame. The pin follows the UTC instant on refresh. The map uses the returned valid time for its marker and station sample, marks substitutions and rejects mismatched leads and missing future data. Chart offsets and model leads have separate origins. At the same valid instant the local test showed +6h on the station chart and +12h on the 00Z GFS run.
- Click an unoccupied spot to inspect its Maidenhead grid, coordinates, distance, bearing, nearest grid sample and available METAR. The distance to the sample describes its spatial precision. Waypoint changes the route. Save QTH adds an inactive location. Copy uses the clipboard and displays the coordinates if permission fails.
- Ran 49 backend and 15 frontend tests, a production TypeScript/Vite build and 12 temporary render checks across four workspaces with dashboard, packet and partial inputs. Existing bundle size and TestClient deprecation warnings remain.
- Exercised the local browser at 1180×740, 1280×720 and 1560×940 across the pass. Checked live GFS, keyboard stepping, radar and forecast playback, forecast layer locks, Marine and Custom, map focus, both rails, inspection, waypoint creation, the legend, and bidirectional time alignment. Confirmed both chart endpoints and a +48h pin across New Year. A requested 2 January 06:00Z correctly reported the nearest available frame at 00:00Z. Returned to Analysis.
- Still to exercise on target hardware are scaled WebView2 layouts, live HRRR warm-up and cycle changes, packet switching during a fetch, context restoration and prolonged pan/zoom. The save form was opened without writing a test location. Clipboard writes and a real hourly rollover were not exercised.

<a id="operator-workspaces"></a>
### Comms Terminal and WX Dispatch · 31 December 2026

Three independent reviews covered the terminal, bulletin and packet handling, and operator tasks spanning both workspaces.

**Comms Terminal**

- The directory selects a peer and shows its draft. Choose All traffic for the combined log. Search covers peers, message text and metadata. The packet and session filters use the same direction and peer rules. Browsing history pauses automatic scrolling. Latest returns to the end.
- The composer shows the destination, UTF-8 bytes and an estimated compressed size and airtime. Enter simulates a transmission and Shift+Enter adds a line. Simulated TX starts at zero, separate from sample traffic. Diagnostics can be hidden to give the session more room.
- Home and the weather source have separate identities. In packet mode, the simulated position beacon and peer inspector still use Home. Decode Dashboard is a preview. Sim WX2 adds simulated traffic. The decoder distinguishes a CRC mismatch from other failures. Loading the current local frame uses local weather provenance.

**WX Dispatch**

- Request builder and Bulletin reader share the center pane. Selecting a NOAA product opens the reader. Search the catalog by region, title or product ID. During a bulletin change, previous content is cleared and copy and pop-out require a successful response matching the selected ID.
- Save setup remembers coordinates, grid resolution, times, fields and local forecast hour in this workspace until reload. The query is text for an external mail client. Review in Comms stages a snapshot of it with a UTC timestamp and raw byte estimate. Choose the simulated destination, then insert or append. Staging, insertion and simulation are separate actions. The simulator does not contact Saildocs.
- The GRIB estimate describes the query response. The local GFS encoder produces one fixed-field WX2 for a chosen hour. Its preview reports the actual encoded size and CRC. Saving still uses the server's matching preview check. Changing bounds or the local hour hides a mismatched result.
- Search the inbox by callsign, source, grid or CRC. An active packet cannot be deleted here. Deletion requires confirmation against a specific packet ID. In the Import WX2 tab, verify a file or pasted frame, inspect the result, then explicitly save and optionally open in Weather. The Comms import shortcut retains its labeled combined save-and-load action.

**Verification**

The production build, 26 frontend tests, 49 backend tests and 12 temporary server-render checks passed. Vite reported large bundles and FastAPI TestClient reported its httpx deprecation warning. Local browser checks included 1180×740 and 1560×940, a multibyte peer draft, staging and append, peer isolation, local simulated TX, decoder preview, diagnostics, bulletin selection, inbox search, invalid WX2 rejection, and a restored New England setup with WAVES and a +12h local GFS preview. Switching to Home hid the previous result. The live test did not save or delete inbox packets, send mail, key a radio, or exercise native WebView2.

**Follow-up ideas from the reviews**

1. **One inbox across workspaces · implemented below.** Centralize record identity, refresh and mutation events across Weather, Dispatch, the field modal and Comms. Test two records with identical CRCs, deletion during refresh, and a pending import that finishes after navigation. A new record should appear once and never hijack the current view.
2. **Airtime budget · implemented below with area held fixed.** Let the operator set a time ceiling for a selected link rate. Compare query reply estimates against it. Offer explicit alternatives using fewer hours, a coarser grid or a smaller area. Keep the original settings available and show which fields each alternative retains.
3. **Session review.** Add an opt-in local export of selected frames and a read-only replay mode. Preserve peer, source, UTC, direction and integrity flags. Preview included fields, allow removal of positions and payloads, and label simulated frames in both the export and replay. Replay must never enqueue an action.
4. **Regression harness.** Run deterministic browser fixtures for slow bulletin A followed by fast B, an invalid replacement file, an expired cached bulletin, a model cycle change before save, and a remote packet viewed while composing a Home beacon. Assert both visible status and that no unintended store mutation or workspace jump occurs.

<a id="field-workflows"></a>
### Airtime, shared inbox, seven-day symbols and field usability · 31 December 2026

**How to exercise the changes**

1. Open Dispatch → Request builder. Start with a 0.5° grid, 0/12/24/48 hours, PRMSL, WIND and TMP. Set the payload rate and seconds available. The session defaults to 2400 bps and 120 seconds. If over budget, expand Fit to limit. Compare the retained times and resolution, apply an alternative and restore the original. The planner never changes the area or fields. With no viable option it suggests revising the request. It never sends anything.
2. Use Preview WX2 to compare a single local frame against the expected GRIB reply. The frame size comes from the encoder. Reply size is a provider estimate. Both time calculations assume payload bits divided by nominal rate. Allow extra time for setup, framing, retransmission and changing link conditions.
3. Inspect the same archive through Weather → Directory → WX2, Comms → WX2 inbox, Dispatch → Inbox and the Off-grid field toolkit. Search by callsign, station, grid, ICAO, CRC or source and filter by provenance. Each view has its own filter. Weather uses compact shortcuts. The larger panels offer export and confirmed deletion. The active or opening packet cannot be deleted from the panels.
4. Open a simulated record. Compare its packet time to its save time. Confirm the active source and Home grid. Return to live requires a fresh Home surface result. If that check fails the selected packet remains visible with a persistent retry message. The field dialog uses native modal focus and restores focus on close. Dispatch and the field dialog use the same verification and save form.
5. In Weather, select 7DAY. Original SVG symbols and plain names sit beside the temperature ranges. Select a day or press Enter on a focused row to expand precipitation, snow, gusts, sunrise, sunset and UV. Today follows the station calendar. Missing weather codes do not imply clear skies.
6. Check the field toolkit after restarting the Python server. Cache inventory uses the newest inventoried disk cycle for each model. RAM-only frames and hours belonging only to other cycles do not count. Staging reports HRRR failures as well as GFS failures. This is an inventory check, not a guarantee of freshness, usable coverage at a point or full array integrity.

**Integration notes and tests**

The application owns one packet store. Writes from the route planner, simulator, local weather, GFS encoder and imports update the same records and reconcile against the list endpoint. Requests are ordered to ignore superseded refreshes. Record identity is the server ID. Map pins follow the shared list even if the current viewport has its own forecast response. Search and estimates stay local. The store refreshes at startup, on window focus, on explicit refresh and after writes. It does not stream changes between processes.

Passed 58 backend tests and 38 frontend tests, plus a production TypeScript/Vite build and 12 temporary render checks. The known Vite chunk-size and TestClient deprecation warnings remain. Tests used temporary packet storage for ingestion, source identity, same-CRC records, deletion, pin removal and reload. Delayed list responses, pending saves after a view closes, missing timestamps and stale-list retention are covered separately.

Local browser checks included 1180×740 and 1560×940. At 1200 bps and 120 seconds, a 31,801-byte estimated reply exceeded the 18,000-byte allowance. Keeping 0.5° and selecting 0h and +48h produced a 15,900-byte estimate (106 seconds). Restore recovered all four times. Also checked a local WX2 preview, inbox filters, active deletion lock, a simulated record opened from Comms, return to Home, day expansion by mouse and keyboard, and Escape focus restoration. The running server used the previous inventory handler. The updated Python inventory function was checked independently against the local NPZ cache. Native scaled WebView2 and RF throughput remain unverified.

**Next reviews by operator perspective**

| Operator | Problem to try next | Acceptance check |
|---|---|---|
| First-time user | Explain the difference between the packet's source, the station being viewed and the Home beacon. | Ask a new user to name all three and return to Home without opening settings. |
| Low-bandwidth user | Add an optional measured throughput profile or configurable reserve to the nominal payload estimate. | Show the profile and assumptions. Keep original and adjusted estimates visible and never change fields automatically. |
| Offline field operator | Add retry for missing leads and a per-run coverage list. | Interrupt one model download. Offer to fetch only the missing leads, identify hours from previous runs and keep usable data visible. |
| Keyboard and low-vision user | Check all six themes at 125%, 150% and 200% scaling. | Tab between seven forecast days, inspect a packet and return to the opener. Verify wind, UV and provenance without color alone. |
| Watch operator | Add read-only replay and an optional, redacted session export. | Replayed frames are unmistakable and cannot trigger a message, a save or a radio command. |

<a id="field-settings"></a>

### Display units and field operation · 31 December 2026

The following work addresses the first-time, low-bandwidth and offline reviews above.

**Individual display units**

Open Units from the top bar. Pick a preset as a starting point or change just one group. Temperature, wind and gusts, pressure, visibility, map and route distance, marine height, cloud ceiling, precipitation and snowfall are independent. Use Save units to persist across launches. Escape and Cancel discard the draft. Existing preset names remain valid. Custom combinations are stored as a validated object in the local configuration.

- Try °F, mph, inHg, km visibility, mi distance, m waves, ft ceilings, inches of precipitation and cm of snow. Reopen settings after restart. Inspect surface, forecast, marine, point inspection, WX2 and the device preview. Compare 25.4 mm of rainfall with 1.00 in. Missing readings should stay unknown.
- Raw data and calculations retain their source units. Map isobars use hPa, wind barbs and vessel-speed controls use knots, and scientific readouts such as solar wind retain their domain units. Conversions should never change model inputs, warning thresholds or the packet format.

**WX Dispatch airtime**

Set a nominal rate, time limit and reserve in whole seconds. Under Measured throughput enter the actual payload bytes and elapsed seconds for one transfer. Enable the resulting rate explicitly. A sample is kept per nominal rate for this session. Time spent retrying during the sample is already included. Reserve extra time only for overhead outside that measurement.

- With a 120 s limit, a 14 s reserve and 9,000 bytes in 60 s, expect 1,200 bps and 15,900 bytes available. A 31,801-byte reply at 2,400 nominal bps should show 1m 47s nominal and 3m 47s planned. Check options, then increase reserve to 120 s. No smaller request should be suggested when zero time is available.
- Changing nominal rate must keep samples separate. Clearing a sample should restore the nominal calculation with the same reserve. The planner does not measure radio traffic automatically.

**Off-grid model repair**

In Off-grid, inspect the model run time and earlier runs. Choose missing hours using the toggles and retry GFS or HRRR separately. If no run exists, Fetch selects a run first. Pre-stage remains available for a fresh set. A full count only reflects the target hours in the latest on-disk run.

- A run change between review and submission must trigger a fresh review. Good hours are skipped. Missing hours are requested serially for one cycle. Results are checked on disk. An older fallback cannot count as a successful repair. Retention protects the latest complete target set while the next run fills.
- Exercise a cached +0h, a successful +6h and a failed +48h. Only +48h should remain missing among these three hours. Retrying +6h again must do nothing. Verify an earlier run remains visible.

**Home and simulated weather**

The saved Home controls the beacon and Dispatch Home area. A viewed packet can be remote or share the Home grid. Open a simulated packet, switch to Comms and check the beacon preview before returning Home. Setting Home requires a confirmed save. To remove the current Home, first choose another saved location.

A simulated personal weather station is marked when its readings contribute to the displayed weather. Clear that simulation to return to live readings. New inbox archives preserve simulated origin locally. Simulated exports carry a filename warning because raw WX2 cannot encode the source. Reimported files are classified as imports.

**Verification and remaining limits**

67 backend and 48 frontend tests passed plus the production build and 12 render checks. Browser checks covered a mixed-unit draft and cancellation, measured rate and reserve, the no-time case, simulated packet labels, beacon preview and return to Home. The running server was an older backend. A separate browser test server timed out, so persistence across application startup and partial retry with an earlier run were exercised with an isolated FastAPI client and fixture data. Restart the branch backend once before testing saves, simulated PWS provenance and selective downloads. No live NOAA repair download or RF transfer was attempted.

<a id="station-and-help"></a>
## Station readings, Easy mode and operator help

### Keeping Home and saved reports separate

- Weather and the X6100 preview show a dash for Feels Like when local temperature, humidity, dew point or wind would make the model's apparent temperature misleading. A pressure reading alone can coexist with the model value. The server omits the mismatched value, and the UI also checks sensor provenance for older servers.
- A blocked return from a WX2 packet now opens Home's PWS controls directly. Clearing or disabling the simulation dismisses the warning while leaving the packet in view. Choose **Return to live** when ready. A separate provider failure still needs a retry.
- Indoor readings no longer stand in for outdoor measurements. A request for another saved station skips Home sensors. A configured device must match, and a late poll cannot undo a newer local reading or a clear.

### Things to try

1. Choose **Weather → Easy mode** for quick access to conditions, alerts and the week ahead. Open a day with Space. The forecast timeline should stay paused. **Full controls** brings back the saved panels and waterfall.
2. Press **?** or choose **Help** in Weather, Comms, Space or Dispatch. Check the feed explanation, station labels, glossary, shortcuts and links. Saved WX2 views have their own guidance.
3. In **Space**, choose a DX target and open **Twilight 24h**. Gold columns mark shared twilight. Jump to an interval, step with the arrow keys, then choose **Now**. The plot samples estimated solar elevation each minute from −6° through 0° for twilight. It does not extrapolate radio conditions or guarantee a contact.

### Verification

83 Python tests, 54 frontend tests, 12 workspace render checks and the production build passed. The browser checks used simulated WS-2902 readings and an existing simulated WX2 report. Both PWS display fixes passed against the running local server, including the X6100 preview and return to live Home. Easy mode survived a reload and restored the saved layout. Workspace Help and two shared twilight windows across a UTC date boundary were checked in the browser.

Restart the Python process after updating for the additional device, source and polling safeguards. Those cases were covered with local fixtures. No physical station or over-the-air transmission was required.

<a id="field-operations"></a>
## Field operations, station health and learning the controls

### Field checklist

1. Choose **Field → Field day** for extra contrast or **Field red** for monochrome in low light. Both enlarge the primary controls, hide the waterfall, stop animated diagnostics and shorten map movement. Choose **Desktop** to restore the saved theme and waterfall. Use Day for color legends. Brightness and native OS menus remain under device control.
2. Open **PWS → Station health · Home**. Look for a recent observation, compare it with the receipt time and check which outdoor values arrived. Battery codes preserve the gateway’s raw convention. When there is no report, check the device configuration and the push destination or polling setup.
3. Check **Off-grid** before leaving coverage. Verify the actual forecast run and required hours. Cache inventory alone says little about freshness.
4. Choose a target in **Space** and open **DX notebook**. Record plans, stations heard or contacts with UTC time, band and notes. Compare overlapping twilight for the saved path or recall the destination against the current station. Entries live in this browser only. Clearing site data can erase them.

### Teaching and troubleshooting

- **Help → Quick start** replays a four-step introduction. The optional first-visit invitation can be dismissed. The practice example uses the planner’s sizing math without changing a real request.
- **?** opens a searchable, locally bundled operator manual with 27 topics. Point at or focus a supported control and press **F1** to open its topic. The device preview keeps its F1–F5 soft keys. Dedicated question buttons beside Station health and GRIB reply also work without a keyboard.
- **Dispatch → Mail draft** supplies copyable To, Subject and Body fields for a plain-text Saildocs request. The operator reviews and sends in an external mail client. Signal Lab implements no Winlink session, outbound email or RF transmission.
- Dispatch starts at 2,400 bps. The 4,070 bps preset and fixed 4.07 kbps references use nominal Fireball MCS 6. A timed sample overrides the planner’s effective rate for that profile. Reserve extra seconds only for overhead outside that sample. Request size, GRIB reply size and actual WX2 wire bytes describe different transfers.

### Health history and verification

The read-only health endpoint returns the matching Home reading and 60 one-minute receipt bins. It does not poll providers. History is bounded in memory and can reset on a device change, clear or restart. Repeated cloud receipts can have the same observation timestamp. An old observation no longer becomes fresh when downloaded again.

91 Python and 66 frontend tests passed along with 12 render checks and the production build. Browser checks included the restarted health route, the enabled station waiting for a LAN push, day and red mode, restoring Desktop, the guided airtime exercise, DX save and recall, the mail draft, title-ranked search, F1 and returning from Help to the open PWS settings. Battery reports, observation age and receipt gaps were checked with fixtures. No live sensor packet, external mail or radio contact was required.

<a id="fireball-winlink"></a>
## Fireball, Winlink files and offline readiness

See [CODEX_HANDOFF.md](CODEX_HANDOFF.md) for local setup, tests and a prompt for resuming this branch.

- In Dispatch or Comms, open **Fireball** for a read-only v0.2 TNC snapshot or a two-station software loopback. Set `HF_FIREBALL_PYTHON` before launching the server to enable local trials. A valid binary WX2 packet up to 4,096 bytes can be tested at a chosen signal-to-noise ratio. You can also paste a CLI report from another machine. Choose **Use trial in planner** in Dispatch to apply the sample. The planner includes session overhead and identifies simulated results. The older 4,070 bps reference is independent of MCS.
- **Mail draft** exports a Winlink Express text template for a Saildocs request or plain message. **Open B2F** reads assembled, uncompressed messages locally and offers a manual save for recognized GRIB attachments. Winlink Express handles the outbox and delivery. Comms remains a simulator.
- **Off-grid → Mission checklist** compares a 6, 12, 24 or 48 hour trip against the cached forecast from one run. Missing GFS leads and stale regional data are shown separately. Manual checks expire after six hours or when the plan or relevant coverage changes.

The installed Fireball package passed a software loopback through the backend test client at +10 dB AWGN. A 190-byte WX2 frame used 196 wire bytes and 10.41 seconds of simulated session time. The live UI imported the report and applied 146 effective bps to the planner. The browser also displayed a template preview, recognized a GRIB attachment in a sample B2 message and flagged missing forecast hours for a longer mission. No email or RF was sent. Physical TNC operation and loading the exported file in Winlink Express still need verification.

97 Python tests, 82 frontend tests, 12 render checks and the production build passed.
