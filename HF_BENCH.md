# Fireball 2.7 kHz HF bench

The bench tests a 300–3,000 Hz audio channel. **Simulate** measures synthetic data over a modeled two-way link. **Create WAV** and **Inspect WAV** let you test synthetic data or the exact bytes of a local file with recorded audio. Skywave never plays or records audio, keys a radio, accesses the station queue or changes the airtime planner from this tool.

In Skywave or the focused Mail & Channels window, press **K** outside a text box, search for **HF WAV** and choose **2.7 kHz HF bench**. You can also open it from **Exchange** or **Dispatch → Fireball**. No station profile is required.

## Connect Fireball

Follow [Measure airtime](NETWORK.md#measure-airtime) to install a matching Fireball checkout and set `HF_FIREBALL_PYTHON` to its Python executable. In the same PowerShell window, check that the installed CLI lists `trial`, `endurance`, `generate`, `analyze` and `receipt`.

```powershell
& $env:HF_FIREBALL_PYTHON -I -m hf_ai_modem.hfbench --help
& $env:HF_FIREBALL_PYTHON -I -m hf_ai_modem.hfbench.calibrate --help
.\launch.bat --network-lab --web
```

For a standalone bench use `python app.py --hf-bench --web`. This launcher serves the bench and a field log on 127.0.0.1 port 8768. It has no station, mailbox, weather or radio control routes. It uses the smaller `requirements-mail.txt` dependency set and the built `frontend/dist/hf.html`. The full dashboard and both mail desks keep the same bench tools. Only the standalone launcher includes a field log.

The bench runs one local modem job at a time. Most jobs have a three-minute limit. Reference generation and receipt checks with more than 12 frames can take up to five minutes. **Stop** cancels the current job and remaining runs in that group. If an older Fireball installation lacks these operations, update that environment and restart Skywave.

## Measure a repeatable exchange

1. Start with **OFDM · 256-QAM**, **Stable + weak echo**, +32 dB, 24 frames, eight frames per turn, 550 ms turnaround, one retry, zero impulses and seed 42. Run the simulation. Check the confirmed frame count and whether the host prepared its replies on time.
2. Choose **Stable vs. skywave**. Both paths use the same payload and radio model. The second path adds two equal-power fading components in place of a dominant signal with a weak echo. Compare the two rows under **Same payload**.
3. Choose **Run → Compare waveforms** to test OFDM and single carrier at both modulation orders. Each run uses the same channel, seed, SNR, frame count, turn settings, retry limit and impulse rate. Payload sizes and durations vary. Compare complete rates across those different payloads. Complete transfers appear first, in descending scheduled rate. A stopped comparison or four incomplete transfers yields no recommendation. Select a row to load that waveform for a single run. **Save comparison** exports the measurements and adjusted rates as JSON.
4. Choose **Three consecutive seeds** on the path of interest. Try a lower SNR, occasional impulses, a longer turnaround or a different modulation order, changing one setting at a time. SNR uses a 2,500 Hz reference. **Noise only** isolates the modem from fading and radio impairments. **Good**, **Moderate** and **Poor** isolate two-path fading.
5. Select a turn in the rate chart to see cumulative confirmed bits per second, new decodes and the return receipt. Open **Host processing** and **Receiver detections** for timing, carrier offset and error vector magnitude. **Save all** exports the most recent 24 runs as JSON. Selecting a history row restores its settings. Reloading clears the history.

**What counts toward 10 kbps?** The numerator is eight times the unique payload bytes confirmed by decoded receipts and checked against the original data. The denominator includes all data attempts, replies, switching and timeouts. A pass requires every frame to be confirmed and at least 10,000 bit/s before rounding. Incomplete runs can still have a nonzero confirmed rate. The comparison across seeds pools bits over total link time, including time spent on failed transfers, and uses the newest run per seed at the same settings. The complete-only value credits zero bits to incomplete transfers.

The nominal turnaround covers both switches. The receiver has half that interval to decode a window and prepare its return waveform. The **scheduled rate** uses modeled airtime. When processing exceeds the reply budget, the **adjusted rate** divides confirmed bits by scheduled seconds plus the total excess reply time. It assumes late replies still count. A radio that misses a reply can perform worse. The fully serial estimate adds **all** simulation processing to link time, including the channel model. The computer and its workload affect these timing measurements. A simulation does not establish an on-air data rate.

## Compare impulse repair

In **Simulate → Run → Compare impulse repair**, choose **Skywave + radio**, +32 dB, 24 frames, 12 frames per turn, two retries, seed 31291 and two impulses per second. Fireball runs the same OFDM 256-QAM transfer with and without repair. Compare confirmations, retries, processing time and the adjusted rate. The initial transmission uses identical test bytes and channel settings. If one receiver needs retries, its later transmissions encounter different parts of the same evolving channel.

The optional receiver can retry a failed decode after estimating a short broadband transient. It keeps every frame that already passed CRC unchanged. It can add processing time on poor signals. The repair count records previously undecodable frames that now pass, including any repeated copies. Confirmed bytes and file integrity still determine the result. This option works on OFDM 256-QAM in **Simulate**, **Endurance** and **Inspect WAV → Data burst**. Leave it off for a baseline. **Compare waveforms** always uses the baseline receivers.

## Run a sustained transfer

1. Open **Endurance** and choose **Reset** to reproduce the default 1 MiB synthetic file test. It uses single-carrier 256-QAM, **Skywave + radio** at +32 dB, seed 42, 12 frames per turn, 550 ms turnaround and no impulses. Up to three repair passes resend only unconfirmed pieces. The minimum interval between copies of the same piece is eight seconds.
2. Choose **Accelerated** for 32 KiB, 128 KiB or 1 MiB. Fireball processes the modeled audio as quickly as this computer allows. The main rate uses scheduled airtime, including repair waits. Check late replies and the adjusted rate to see the effect of processing overruns.
3. Choose **Paced** to deliver 20 ms audio blocks on the host clock. This switches the default file to 32 KiB. You can also choose 128 KiB or explicitly reselect 1 MiB. **Allow about 14 minutes or longer for 1 MiB.** The main result uses elapsed wall time, including host work and waits. Late replies may still arrive in time to count. Expired replies receive no credit.
4. Set **Frames per turn** from 1 to 24. Use the **Data burst** buttons to compare 12 and 24. A full single-carrier burst takes 13.90 or 27.70 seconds, respectively. The equivalent OFDM bursts take 15.335 or 30.57 seconds. These include 50 ms of guard time at each edge. Short files use only the available pieces. Larger turns reduce switching and hold the channel longer before another station can reply. **Simulate** retains its 12-frame limit.
5. Select **Run endurance test**. Each finished turn updates the provisional byte counts, pass, retry frames, receipt turns and cumulative scheduled rate. Missing bytes include unsent pieces. A long burst can take tens of seconds between updates. The paced wall-clock rate and file verification appear in the final report. If live counters are unavailable, the elapsed timer continues. **Stop** discards the active job.
6. Check the missing byte count, repair passes and matching BLAKE2s-128 digests. **Save JSON** exports the complete report, including each group of turns. Missing piece numbers start at one on screen and zero in JSON.

| Synthetic file | Accelerated limit | Paced limit |
| --- | ---: | ---: |
| 32 KiB | 4 min | 4 min |
| 128 KiB | 4 min | 8 min |
| 1 MiB | 10 min | 40 min |

Strong fading or repeated repairs can exhaust the time limit. Try fewer repairs or a smaller file first. The live view requires a Fireball build with `endurance --progress`. Skywave keeps the latest validated turn in memory for that job and drops it on completion, error, Stop or disconnect.

The test counts only unique confirmed bytes of the original file. It excludes frame headers, duplicates and padding. Meeting 10 kbps requires a complete, byte-for-byte verified file and at least 10,000 bit/s on the selected clock before rounding. Both clocks measure a simulation. To check recorded audio, continue below.

## Calibrate the audio path

1. Open **Calibrate → Create calibration WAV**. The six-second mono file contains two short chirps and four seconds of equal-amplitude tones spaced 100 Hz apart. Choose **Check clean reference** to measure that file directly.
2. Save the calibration WAV and record your audio path separately. Keep both chirps and the full tone interval. Choose the recording and select **Measure response**. The same PCM format and size limits as data recordings apply.
3. Drag along the graph or use the arrow keys to inspect all 28 tones from 300 to 3,000 Hz. The shaded region shows the 900–2,400 Hz band. Its median sets the zero line. **Ripple** is the difference between the strongest and weakest tone levels. The table below lists each measurement.
4. Compare the response with the clean file. Look for clipped samples, weak band edges, frequency offset and clock error. Changes during a recording, including fading, can affect the measurements. Repeat on a stable path and save the JSON for comparison.

The tone-to-residual measurement includes noise, distortion and changes in the audio path. It is capped at 90 dB and cannot establish RF SNR. Calibration leaves all radio settings unchanged.

## Check WAV files

1. In **Create WAV**, choose one waveform, 1–64 frames and a fresh seed. Select **Create reference**, save the WAV and record the waveform, frame count, seed and content ID. The 48 kHz mono reference contains a synthetic data burst and a half second of silence at either end. Simulations remain limited to 32 frames.
2. Select **Inspect reference → Analyze WAV**. Verify a full decode and the same content ID. **Inspect clean reply → Check receipt** checks the return decoder directly if the reference is still open. This is a file loopback.
3. Record your receive path separately in an isolated bench setup. Preserve the complete burst with some silence at each end. Use **16-bit PCM WAV**, mono or stereo, at 44.1 or 48 kHz. Recordings must be 1–120 seconds and at most 16 MiB. In **Inspect WAV → Data burst**, select the original waveform, choose or drop the recording and run **Analyze WAV**.
4. Compare the recording with the clean file. The receiver evaluates stereo channels independently and reports the selected channel. The 99% width describes audio power in the file. Check clipping, missing frames and carrier offset. Each accepted frame passed its integrity check. Full recovery also checks the transfer digest. A partial content ID alone cannot verify missing bytes.
5. When a single unambiguous transfer has valid frames, select **Save reply WAV**. This creates a 48 kHz BPSK receipt. At the sender, choose **Inspect WAV → Reply**, restore the original settings and check the recorded return path. Old replies can match repeated settings. Use a fresh seed for each independent experiment. A receipt carries no proof of station identity.
6. If a matching receipt confirms only part of the transfer, **Save retry WAV** creates a burst with the missing frames. The UI numbers frames starting at one. JSON indices start at zero.
7. At the receiver, choose **Add retry WAV** on the partial result, select the new recording and run **Analyze WAV** again. To start fresh, load the latest WAV first and add the previous files under **Earlier recordings**. Use up to two earlier recordings, no more than 32 MiB and 180 seconds across all files. Each must contain a single matching transfer. The receiver combines unique verified frames and can save a cumulative reply. Audio measurements and detections describe the latest file.

## Carry a local test file

**WAV contents are unencrypted. Use non-private test files only.** Anyone with the audio can recover the bytes. A file can contain identifying metadata even when its filename is omitted.

1. In **Create WAV**, switch from **Synthetic** to **Local file**. Choose a nonempty test file. A precompressed file or disposable `.fbn` export works as-is. Skywave shows the required frames and waveform limit. Fireball adds a 28-byte envelope and pads only the final frame. It preserves the file bytes, with no additional compression or filename.
2. Set a fresh seed and create the reference. Inspect it directly first. On receipt, **Save verified bytes (.bin)** appears only for a complete, unambiguous transfer with a verified length and BLAKE2s-128 digest. This saves an opaque binary file at your request. Skywave does not open, interpret or import its contents. Integrity alone cannot establish trust in the sender.
3. In **Inspect WAV → Reply**, choose **Use original settings** if the generated reference is still open. Otherwise restore the waveform and seed, select **Local file** and choose the exact same bytes. A matching partial reply can regenerate just the missing frames.

| Waveform | Maximum file size at 64 frames |
| --- | ---: |
| OFDM · 256-QAM | 123,172 B |
| OFDM · 64-QAM | 92,068 B |
| Single carrier · 256-QAM | 110,756 B |
| Single carrier · 64-QAM | 75,556 B |

Only selected bytes, audio and test options go to the local Skywave server. Original file bytes go to Fireball on standard input. Earlier recordings and a file-based receipt check use a temporary private directory removed after the check. JSON exports omit names, file contents and audio. They can include file size and digest. Closing the bench discards the in-memory audio, input files and file results. Files you explicitly save stay on disk.

## Time a manual exchange

For a sustained 10 kbps check, try 24–64 well-filled frames. The short six-frame default is useful for a functional check. The total time budget at 10 kbps is eight times the user byte count divided by 10,000. Subtract the reference WAV duration and 1.263 seconds for the reply to estimate how much time remains for handling, retries and decoding. A negative result means the two files alone exceed the budget.

1. Save a reference made with a new seed. **Create WAV** shows the maximum time for 10 kbps and the remaining allowance after the data and reply WAVs. If audio alone exceeds the limit, use the short burst to check recovery. For example, 24 full synthetic OFDM256 frames allow 36.96 seconds total, leaving about 4.23 seconds beyond playback. Choose **Start timer** just before starting playback externally. Skywave opens **Inspect WAV → Reply** with the original waveform, seed and frame count. It never starts playback itself.
2. Load the recording of the return path and choose **Check receipt**. The timer keeps running through missing or partial receipts, retries and operator actions. **Open matching reply** restores the expected settings if you switch away.
3. A complete receipt matching the original test freezes the timer. The displayed rate is eight times the confirmed user bytes divided by elapsed seconds through receipt processing. For a local file only the original bytes count. The envelope and final-frame padding use airtime but earn no credit. Use **Save timing** to keep the separate JSON result. **Reset timer** clears the measurement. Closing or reloading the bench discards it.

**Operator-timed, route unverified.** The timer cannot establish that audio traveled over radio. A previously saved reply can match reused settings. A known clean loopback gets no rate. A reply selected or checked before the original WAV duration plus the 1.263-second reply could have elapsed also gets no rate. File duration alone excludes operator delays, turnaround and other recordings.

## Keep a field log

Use the standalone launcher. **Add to field log** records one finished timed exchange per content ID. Use a new seed for the next test. If a burst or return path fails, choose **End as failed** and confirm **Log failure and stop**. This records all elapsed time with zero delivered bytes. The log excludes simulations, known clean loopbacks and impossible early replies. It includes only entries you add. Resetting the timer or leaving the bench without adding a result discards that timing.

Choose **Field log** to see the running totals and add setup notes. Overall bit/s uses eight times all completed user bytes divided by the elapsed seconds of every logged attempt. Start a new log when the path changes. **Save log** exports JSON containing the entries and notes, with no WAVs or payload bytes. Keep notes free of private data. **Import JSON** accepts a complete log in an empty session or up to 32 timing reports at once. The 200-entry limit applies to the session. A duplicate content ID or malformed entry rejects the whole import. Export before closing or refreshing the tab.
