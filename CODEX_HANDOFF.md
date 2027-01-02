# Aurnix Skywave · Codex handoff

## Resume work

The [2.7 kHz HF bench](HF_BENCH.md) is paired with the Fireball `hfbench` module on `astra/hf-bench` in both local checkouts. Start with `python app.py --hf-bench --web` on port 8768 for Endurance and a field log. From the workstation or practice window press **K** and search **HF WAV**. The installed modem provides the PCM experiments separately from the vendored Network code. Use synthetic data or non-private test files. The calibration, data, receipt and retry workflows use local files only. Timings distinguish scheduled airtime, paced simulation and manual exchange on an unverified route. There is no hardware validation yet.

The [Network guide](NETWORK.md) covers native **Mail (5)**, **Channels (6)** and the two dedicated launch modes. Start with `python app.py --network-lab --web` on port 8767. This creates disposable station data and an optional loopback TLS HUB. The focused `--mail` launcher on port 8766 uses saved stations. The full workstation and focused desk share React's NetworkView, the station API and the on-disk mailboxes.

Fireball owns the protocol. Edit its standard-library modules first, then run `python tools/sync_fireball_network.py ../fireball` and `python tools/sync_fireball_network.py ../fireball --check`. The snapshot includes its MIT license. The optional modem runs in its own Python environment via `HF_FIREBALL_PYTHON`. Set `SKYWAVE_TEST_MODEM` to the same executable for integration tests. Build all three HTML entries with one frontend build. Test both focused windows without network services and verify the normal weather workspace separately.

Station data belongs in `~/.hf-signal-lab/network`. Use a disposable root for tests. A local profile can issue a valid receipt. Keep the last-hop evidence visible. Never imply that a simulated receipt represents a hardware contact. The [mailbox configuration](MAILBOX_NODES.md) is host supplied. Keep it, real keys, station files and messages outside version control. The manual exchange authorizes one poll. A separate 15-minute choice authorizes new traffic to the selected node while the messaging view is visible.

The Fireball loopback lab now defaults to automatic burst sizing. Select **Dispatch → Fireball → Compare controls** with an updated Fireball CLI that accepts `--json` and `--fast-control`. The modem is a separate project. Set `HF_FIREBALL_PYTHON` to its environment before launch. A stock v0.2 installation can still run Standard. At +20 dB, compare adaptive operation and a fixed MCS 10 using the same pinned WX2 file. The 7.21 kbps PHY reference applies to full subframes with a 7% timing allowance. Older v0.2 session reports undercount received control frames by 175 ms each. Use the same modem build for both sides of a timing comparison.

The Network work from `astra/improvements` and Fireball's `astra/airtime` is on the respective main branches. Check the branch and the working tree before editing. The historical `HANDOFF.md` describes the older baseline. The longer development log is in [improvements from astra.md](improvements%20from%20astra.md).

A prompt for a new Codex session follows.

> For HF bench work, start by locating the matching astra/hf-bench checkouts of Skywave and Fireball. Read CODEX_HANDOFF.md and HF_BENCH.md. Verify the build and run the Python and frontend suites. Preserve the separation between simulations, local snapshots and live equipment. Report exactly what you could exercise in this environment.

The repository contains the application and tests. A separate checkout does not inherit local Python environments, cached forecast runs, browser storage, installed Winlink software, connected radios or an existing backend.

## Build and test

Use Python 3.11 or newer, a dedicated virtual environment and Node 22.18+ or 24 with npm. Run from the repository root after activating the Python environment.

```sh
python -m pip install -r requirements.txt
python -m pytest -q
cd frontend
npm ci
npm test
npm run build
cd ..
python app.py --server-only --host 127.0.0.1 --port 18766
```

Open http://127.0.0.1:18766/ on the machine running the server. Rebuild after frontend edits. Restart after Python changes. The server uses the user’s local configuration under `~/.hf-signal-lab`. For isolated testing use a disposable profile. Cached products and user settings should stay out of commits.

## Skywave integration checks

Use the same host and port for browser persistence. Keep the legacy storage names. Open Briefing (B), ask a built-in question, and compare the cache inventory with Read GFS from disk. A new disk read replaces the earlier GFS inventory for that cycle. Optional Ollama and Hamlib are explicit local requests. Routine tests use fixtures.

Check History against an older model run. A forward step from the last observation must land on a future lead. Analysis explicitly exits replay. In Space compare a scenario with the source snapshot. In Dispatch a time constraint can change bounds, grid and forecast leads. Verify Restore area and the Saildocs preview together.

## Fireball loopback and v0.2 status

The integration in `backend/providers/fireball.py` and `frontend/src/components/FireballPanel.tsx` has three paths.

1. **Read status** is opt-in and local. It expects an already running Fireball command service at 127.0.0.1 port 8300. It checks the v0.2 greeting before writing STATUS and closes after one snapshot. It never opens data port 8301 or issues a PTT or connect command. A TX counter can advance before an acknowledgement. No rate is inferred for the planner from a status snapshot.
2. **Run loopback** uses the separate [Fireball](https://github.com/Aurnix/fireball) Python environment with its CLI and models. In the shell launching Skywave, set `HF_FIREBALL_PYTHON` to that environment’s absolute Python executable path. For example, in PowerShell with sibling checkouts run the following before starting Skywave.

   ```powershell
   $env:HF_FIREBALL_PYTHON = (Resolve-Path '..\fireball\.venv\Scripts\python.exe').Path
   ```

   The interpreter must support `-I -m hf_ai_modem.cli`. An editable installation of the v0.2 checkout works. Load a current WX2 frame, open a saved packet, or choose a binary WX2Z file of at most 4096 bytes. The backend validates the frame and CRC, runs one isolated two-station software trial, and only accepts a PASS report matching SNR and payload length. The 2.4 kHz AWGN panel defaults to automatic burst sizing and raw bytes. Connected supports one to five subframes per burst. The 150-second timeout limits wall time per trial. The reported session time is simulated air time.

   For a short message, choose **Direct packet → Compare with Fast connected** on a Fireball build with `loopback --packet --json`. This is a software-only experiment. Skywave pins one raw WX2 frame and uses the minimum number of slots in both runs. The fixed presets for +5, +10, +15 and +20 dB are MCS 4, 6, 7 and 10 respectively, with 229, 420, 532 and 987 bytes per slot. Direct accepts up to five slots within Skywave’s 4 KiB frame limit. Choose Connected for larger transfers.

   Direct skips connection setup, rate negotiation and disconnect. The receiver checks the packet and replies with a receipt. Skywave validates the reported mode, receipt, attempt count, MCS path, timings and byte counters. Unsupported or failed Direct trials never retry in Connected mode. Trial history stores up to 20 passes in memory. CSV includes the transfer mode, packet receipt and attempt count without the packet contents. Use Direct samples only for similar short packets.

   **Direct packet → Variable burst → Compare with Full slots** requires a CLI with `--packet --variable-burst --json`. It compares two Direct transfers with the same slots and fixed MCS. Variable uses 4 to 19 blocks of 50 ms for the final slot. A third attempt can use a full slot for compatibility. Skywave verifies block counts against payload size and simulated data time. CSV reports block history, the equivalent full block count and the data seconds saved for that number of attempts. The paired time difference includes retries on each run.

   **Direct packet → Combined burst → Compare with Variable** needs Fireball with `--packet --variable-burst --combined-burst --json`. This comparison changes just the header waveform. The combined request adds 108.33 ms to the data burst and has no separate TX control. The receipt still takes 300 ms and modeled turnaround defaults to 550 ms. Header savings, data savings and paired session differences are tracked separately. A third attempt falls back to the original header and full slots.

   **Try 1 second → Compare with Combined** stages a simulated 64-byte WX2 and 350 ms of hypothetical turnaround. Compact uses a 150 ms receipt. At +20 dB, four blocks fit under one second when turnaround is 433 ms or less. The UI tests both formats at the same turnaround. Check the returned receipt counts, accepted format and fallback timing. Keep non-default turnaround tests and simulated examples out of the planner. **Restore setup** recovers the prior selection. The modem needs `--compact-receipt` and `--turnaround-ms` for this example.

   **Try short example** generates a synthetic WX2 frame locally without fetching weather. Example results are marked in history and CSV and cannot update the planner. **Restore packet** brings back the prior selection.

3. **Import a Fireball CLI result** works without an installed modem package on the Skywave computer. Run the following in the Fireball environment and paste all four lines of the PASS report. A log has no file identity. Check what was tested.

   ```sh
   python -m hf_ai_modem.cli loopback --snr 10 --burst 1 --payload-file sample.wx2
   ```

Choose **Dispatch → Fireball → Use trial in planner** to put application bytes and simulated session seconds into the currently selected profile. This is an explicit choice. An older v0.2 test of 190 WX2 bytes produced 196 wire bytes and 10.41 seconds of simulated session air time, about 146 effective bps. Larger messages can amortize setup differently. The prior 4,070 bps reference remains for comparison and existing payload fields. It is independent of current MCS and modem state.

## Winlink files

- **Dispatch → Mail draft** builds a Saildocs query or plain message. **Comms → Winlink draft** starts with plain text. Check the template preview, then copy or download a literal ASCII .txt template. In Winlink Express place it in the callsign’s Templates folder or use the template editor. Open a new message, select the template and verify recipient, subject and body. Express controls outbox and delivery.
- **Comms → Open B2F** reads up to 24 assembled B2 messages locally. Test body and attachment searches, GRIB filtering, sender-only reply drafts and explicit excerpt insertion. Confirm clearing discards the reader’s temporary replies and leaves the plain editor alone. Only GRIB filenames with the expected signature offer a manual save. The reader does not decompress radio streams, authenticate senders or interpret GRIB fields.
- **K → email** opens the same Comms draft from any workspace. The finder also accepts reply, modem, units and other task names. Shortcuts should leave focused text fields and open dialogs alone. Test template prompts, byte count, punctuation undo and the incomplete-field export guard.
- The regular Comms send controls remain a simulator. Fireball and Winlink are independent integrations. No automatic Winlink gateway, account login or live transmission path is implemented.
- Reference material includes [Winlink Express templates](https://winlink.org/content/winlink_express_message_templates), [Winlink message packaging](https://winlink.org/sites/default/files/downloads/winlink_data_flow_and_data_packaging.pdf) and [Pat’s B2 message library](https://github.com/la5nta/wl2k-go/blob/master/fbb/message.go).

## Field verification

Open **Off-grid → Mission checklist** and select the intended time away. Inspect the UTC run time, GFS coverage through the next discrete lead, and optional regional HRRR frames. The checklist does not combine runs. Manual checks expire after six hours and reset on changed plans or relevant coverage. Local file counts alone cannot verify a route, alerts or radio reception.

Tests use fixtures for station reports, Winlink messages and the TNC transport. Physical station receipt, a running hardware TNC and template loading inside Winlink Express need local verification. Keep any mail or RF test separate from routine software validation.
