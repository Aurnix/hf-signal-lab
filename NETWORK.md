# Skywave Mail & Channels

Skywave includes a callsign mailbox, offline conversations and a Fireball Network station. You can write, read, search, queue and exchange messages without Winlink Express, an Internet mail account, a model or a radio. A Fireball callsign addresses a station. To work with a saved message from an email client, see [Import and export mail](MAIL_BRIDGE.md).

## Open the right window

| Start from the Skywave directory | What opens |
| --- | --- |
| `.\launch.bat --network-lab --web` | Practice at `http://127.0.0.1:8767/`. Two temporary profiles and an optional local HUB. |
| `.\launch.bat --mail --web` | Mail & Channels at `http://127.0.0.1:8766/` with your saved station data. No weather downloads or radio controls. |
| `.\launch.bat --web` | Full Skywave at `http://127.0.0.1:8765/`. Choose **Mail** or **Channels**. |

With the full desktop dependencies, omit `--web` to use the native window. Use `--server-only` to manage the browser separately. Press Ctrl+C in the server terminal to shut it down. The focused modes only listen on 127.0.0.1.

**From source**, use Python 3.11 or later and build the frontend from the repository root with `npm.cmd --prefix frontend ci` and `npm.cmd --prefix frontend run build`. Use Node 22.18+ or 24. A release containing `frontend/dist/mail.html` already has the built interface. The focused browser modes need only the Python dependencies below.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-mail.txt
.\launch.bat --network-lab --web
```

For the weather workstation or native desktop, install `requirements.txt` in that same environment. No separate Fireball installation is needed for text, file exchange, local profiles, the IP mailbox or practice. The simulations use the additional setup under **Measure airtime**.

## First contact in practice

1. Start **Network practice**. The amber strip marks disposable station data. FIELD1 has mail from FIELD2 and a direct message waiting to go out. In Channels open **#general**, then open **FIELD2** under Direct messages.
2. Choose **Exchange**. Confirm FIELD2 and **Instant local copy**, then choose **Exchange now**. Open FIELD2 to check the incoming DM. Switch back through **Station profile**. Reply to the message in **Mail** and queue it. Exchange once more and check **Sent**.
3. If **Try HUB** is available, use it from FIELD1. Review HUB and check the channel list. **Connect and exchange** makes a single TLS connection over loopback. Check Mail for a practice CSV and Channels for HUB's post. To send a return receipt, review and exchange again.
4. For a conversation, review HUB and choose **Keep linked for 15 minutes** before starting the link. Post in **#general**. Look for **Confirmed by HUB**, then open the reply thread. Stop from the blue link strip. Only new practice posts from FIELD1 receive a fixed automated reply.
5. Stop the practice server to remove the temporary mailboxes and keys. Reloading the page alone preserves the exercise. Files you save manually stay on disk. An installed OpenSSL command-line tool enables the temporary HUB. If it is absent, FIELD1 and FIELD2 still work. The practice server ignores the real mailbox directory.

## Use your own station

**Mail & Channels** uses your saved Skywave callsign when available. Otherwise enter a callsign or select an existing profile. Use 1–8 letters, digits, `/` or `-` with at least one letter or digit. **Profiles** creates additional local stations. Everyone using this app locally can switch profiles. Store private computer accounts separately.

Press **5** for Mail, **6** for Channels and **K** for tools outside editors. In the full workstation, **?** opens the operator manual. The focused window has a station guide. In Channels, **/** opens message search.

* **Mail** has folders, contacts, search, priorities, expiry, threading, reply, forwarding and attachments. Drafts save locally. If another window changed a draft, compare the versions or keep both. A queued message goes to Outbox. The Exchange button on that message selects its destination or configured next hop. An exchange moves all eligible traffic with that peer.
* **Channels** groups public conversations as `community/channel`. New profiles join `skywave/general`. Join the same topic at both stations. Use @callsigns, threads and reactions, or address a DM directly. The participants list reports when your station last heard a call. A timestamp alone says nothing about current availability.
* **Photos** can be pasted or dropped in a composer. Send a small JPEG preview up to 4 KiB, an HF copy up to 24 KiB, or the unchanged original within the message limit. Requesting the original prepares a reply. The sender must still choose the file. Originals may carry location metadata. A message accepts four files totaling at most 1 MiB.
* **Weather** in the full app can attach a saved WX2 packet or a Dispatch preview. The frame carries time and coordinates. Check them before sharing. A recipient can verify the CRC and read conditions using local display units. In full Skywave, choose whether to save and open the packet on the map. In the focused view, use a saved file for WX2 exchange.

## What the labels mean

| Label | Evidence at this station |
| --- | --- |
| Queued | Mail or a DM is saved for later transfer. |
| Handed off / awaiting receipt | A neighbor acknowledged the complete item. The destination still owes a receipt. |
| Delivered | A matching receipt returned from the destination callsign. This gives no read status. |
| Published locally | A post is available to subscribed peers on their next exchange. |
| Confirmed by a peer | That neighbor acknowledged the post. Other subscribers may still be offline. |
| Local profile, HF simulation, IP node, TNC or file | How this station observed the latest receipt or arrival. One label describes a single hop. |

**A local test profile can issue a matching receipt.** To reach someone elsewhere, avoid creating their callsign on this computer. Use one of the following paths.

* **Files** exports a bounded `.fbn` file. Select channels explicitly. Inspect and import at the other computer. Bring a return file back for progress and receipts. Repeat until both directions are idle. Interrupted transfers continue at the last confirmed offset.
* **IP node** uses an operator-provisioned mailbox. [Set up a trusted node](MAILBOX_NODES.md) with mutual TLS. One poll is the default. A 15-minute link exchanges new eligible traffic while Mail or Channels is visible. It ends on stop, expiry, profile change, leaving these views, policy changes or a failed poll. A poll already in flight may finish.
* **Routing** chooses a next hop for a callsign, or `*` for a default relay. Set forwarding on only at a station meant to carry third-party traffic. For A → HUB → B, exchange A with HUB, B with HUB, then A with HUB again. More returns may be needed on one-poll links. HUB can read relayed content.
* **Node** shows local courier health. The [Fireball project](https://github.com/Aurnix/fireball/tree/astra/airtime) provides the folder worker, mailbox listener and operator-controlled TNC bridge. The Skywave Exchange simulations never key a radio.

Keep `~/.hf-signal-lab/network` private and use the same directory for a companion Fireball process. Back it up with the station stopped. Use bundles for transfer between machines. File and radio contents are readable. Checksums detect corruption. Callsigns on open links are self-declarations. TLS authenticates the immediate configured peer.

## Measure airtime

Install the matching Fireball checkout in a separate virtual environment. The following example starts in the Skywave directory with a sibling `Fireball` folder.

```powershell
python -m venv ..\Fireball\.venv
..\Fireball\.venv\Scripts\python.exe -m pip install -e ..\Fireball
$env:HF_FIREBALL_PYTHON = (Resolve-Path ..\Fireball\.venv\Scripts\python.exe).Path
.\launch.bat --network-lab --web
```

Queue fresh traffic before each comparison. Simulated HF compresses batches of small messages, uses compact link receipts and defaults to 550 ms total turnaround. The estimate is for the outgoing first attempt. The exchange result includes replies and destination receipts. Trial rates use bytes at the modem interface. The benchmark report uses restored application payload bytes.

| Link | Best use |
| --- | --- |
| HF · 2.4 kHz | Up to 32 KiB of original envelopes per run, across both directions. Batch short messages to share the radio turnaround. |
| HF resume | Larger envelopes or short contacts. One to four rounds per run, up to one packet each way per round. Look for **Continue exchange** and the confirmed-byte meter. The browser remembers pending link settings for the pair. Verified byte counts live in the station database. |
| Wideband | Up to 2 MiB of original envelopes per run. Simulated complex IQ packets up to 64 KiB. Choose a 25 kHz to 2 MHz profile with noise or multipath. |
| Speed lab | Compare one seeded packet on all six profiles. A successful result requires CRC and exact recovered bytes. |

For a separate 2.7 kHz experiment, choose **Exchange → HF bench** or press **K** and search for **HF WAV**. The [HF bench guide](HF_BENCH.md) covers channel comparisons, passband calibration, generated audio, recorded data and reply checks. The bench defaults to synthetic data and leaves the queue unchanged. **Local file** can carry a disposable test export. The audio is unencrypted, so use only non-private data.

All timings are model results. Wideband includes no radio turnaround or link ACK. Use the independent station and channel settings when comparing results. Save any file before opening it in another program and verify its source.
