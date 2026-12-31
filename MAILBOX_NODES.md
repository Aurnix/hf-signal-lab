# Poll a trusted Fireball mailbox from Skywave

An operator can use **Exchange → IP node** to exchange mail, messages and selected
channel posts with a configured Fireball Network server over terrestrial IP.
The server can hold messages until the recipient checks in. A single
operator-confirmed exchange is the default. For a conversation, the
operator can start a 15-minute foreground link. No radio, PTT or modem
is involved. Try the entire flow on a disposable local HUB with
`python app.py --network-lab --web` and the OpenSSL command-line tool.

## Check for mail once

1. Open your station and choose a configured mailbox callsign. For mail
   addressed to someone beyond the mailbox, configure the station's route
   through that node first.
2. Review the poll. Check both callsigns, the eligible outgoing message
   and receipt totals, selected channels and relay permissions. This step
   reads local data only. Even an empty queue may have incoming mail or
   link acknowledgments to exchange.
3. Confirm the action that names both stations. This opens one authenticated
   connection, submits one bundle, collects one response and disconnects.
   There is no background poll or automatic retry.
4. Review the result. A partial transfer resumes on a later confirmed poll.
   When you receive mail in a response, the return receipt travels on your
   **next poll**. A handoff to the mailbox can mark mail **forwarded**.
   Only a matching receipt from the destination makes it **delivered**.

The preview totals the first 64 eligible envelopes, including complete
attachment lengths as encoded on the wire. The server and client negotiate
the smaller byte budget per direction. Pending acknowledgments and resumed
prefixes affect how many bytes actually travel. Each review is single-use
and expires within two minutes. Changes to the station, connection settings,
certificate or key require a fresh review. Restarting Skywave also clears
reviews. If a connection fails after submitting a bundle, the server may
already have accepted it. Check the queue and review another poll to resume.

## Stay linked for a conversation

After reviewing the same station pair, check **Keep linked for 15 minutes**
and choose **Start 15 min link**. This authorizes the current queue and
**new eligible mail, DMs, files, posts, reactions and receipts** for that
specific peer during this session. It covers eligible messages queued by
other clients using the same local station. Review relay and channel
permissions first. An unselected box keeps the one-poll behavior.

* The blue strip shows the node and remaining time. The browser checks
  every five seconds when idle and one second after an active exchange,
  with one request at a time. It pauses checks in a hidden tab. The
  15-minute deadline stays fixed. No background worker runs on the server.
* Choose **Stop** to end the session. Switching station, leaving both
  Mail and Channels or closing the window ends local checks. An exchange
  already in progress may finish. Inspect Activity before retrying.
* A failed request, changed routes or channel membership, different
  credentials or relay settings require a fresh review. Starting a new
  session for the same station replaces its old grant. The grant lives
  only in memory. Restarting the service clears it.

## Host operator setup

Arrange access with the trusted node operator. Each end needs its own
certificate and private key, a configured certificate authority, and a
verified SHA-256 fingerprint of the other end's leaf certificate. A server
must support Fireball Sync over mutual TLS 1.3. This requires separate
credential provisioning. Skywave supplies no certificates or keys.

Keep all settings and credentials in a private local directory outside
the application checkout and web assets. The examples use station ALICE
and server HUB. Replace sample names, address and fingerprint with the
values agreed with the operator.

**1. Create the Fireball client configuration** in `alice.json`.

```json
{
  "ca": "network-ca.pem",
  "cert": "alice.pem",
  "key": "alice.key",
  "peers": {
    "HUB": {
      "sha256": "<64 hexadecimal digits from HUB's leaf fingerprint>",
      "topics": ["skywave/general"],
      "trust_relay": true,
      "accept_relay": false
    }
  }
}
```

Use a client-authentication certificate, with the leaf first and any
intermediates following it. The PEM private key needs to be readable by
the Skywave process without a password prompt. Restrict access to that
account. Keep the private key on its own station. Exchange fingerprints
through a trusted channel. The node operator must bind ALICE to the
client certificate's fingerprint on HUB as well.

* `trust_relay` allows HUB to carry mail for other recipients and to
  forward posts, mail and receipts from other authors. Enable this only
  for a node trusted to make those claims. The node must also accept relay
  traffic from ALICE for mail addressed beyond HUB.
* `accept_relay` allows HUB to submit traffic addressed onward through
  ALICE. This also requires relaying to be enabled at ALICE.
* `topics` limits sharing to the listed channels already joined at the
  station. Configure matching permissions at both ends. Even the default
  general channel needs explicit selection.

All three settings are optional. Omitting them permits only direct
traffic between ALICE and HUB. The connection protects one hop. A trusted
mailbox operator can read stored messages and assert forwarded authorship.

**2. Create a Skywave allowlist** in `mailboxes.json`. Each station can
have several peers, each with its own target and client configuration.

```json
{
  "ALICE": {
    "HUB": {
      "config": "alice.json",
      "address": "192.0.2.10",
      "hostname": "node.example",
      "port": 7943,
      "max_bytes": 262144
    }
  }
}
```

The example address is reserved for documentation. Use the operator's
actual numeric IPv4 or unscoped IPv6 address. Use the server certificate's
DNS subject alternative name for `hostname`. Skywave verifies that name
and the configured certificate fingerprint. The connection goes directly
to the configured IP without a DNS lookup. The port must be 1–65535.
The per-direction limit is 1,024–2,097,152 bytes.

Use uppercase callsigns. Both JSON files must fit 128 KiB each. Paths
inside a file are absolute or relative to that file's directory. Use
plain local files without symlinks, Windows junctions, UNC paths or
parent-directory references. Keep each credential file within 1 MiB.

**3. Set the environment variable** for the process launching Skywave.
For example, in PowerShell from the Skywave project directory, run

```powershell
$env:SKYWAVE_MAILBOX_CONFIG = 'C:\SkywavePrivate\mailboxes.json'
.\launch.bat
```

Use an absolute path. If the variable is unset or the active station has
no entries, there are no mailbox peers available. The browser can select
only a configured peer. It cannot provide a hostname, socket address,
file path or credential. Connection errors deliberately omit private
paths and certificate details.

## Verification

`python -m pytest -q tests/test_network_mailbox.py` exercises the local
application API and a real TLS handshake with a disposable server on an
ephemeral loopback port. The tests use the OpenSSL command-line tool to
generate isolated temporary credentials. They contact no external service.
