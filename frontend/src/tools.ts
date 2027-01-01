// Only navigation actions belong here. Finding a tool must never submit a draft or run a trial.
export const tools = [
  ["compose", "Write an email", "Mail", "skywave native callsign compose message fireball network"],
  ["mailbox", "Skywave Mail", "Mail", "inbox sent draft outbox contacts attachments fireball network"],
  ["channels", "Channels and direct messages", "Channels", "community chat dm threads reactions mentions fireball network"],
  ["exchange", "Fireball Network exchange", "Network", "local copy hf resume direct simulation peer queue transfer"],
  ["transfer", "Carry exchange files", "Network", "fbn offline import export partial transfer resume"],
  ["ip-node", "Trusted IP mailbox", "Network", "node poll tls connect remote live link chat"],
  ["route", "Relay routing", "Network", "forward route next hop"],
  ["station-log", "Station activity", "Network", "log history receipt handoff"],
  ["profiles", "Station profiles", "Network", "new callsign create local switch"],
  ["node", "Courier node health", "Network", "worker relay status folder"],
  ["speed", "Wideband speed lab", "Network", "iq bandwidth bitrate simulation benchmark"],
  ["hf-bench", "2.7 kHz HF bench", "Comms", "fireball radio 10 kbps simulation channel fading wav audio capture waveform modem ofdm single carrier bpsk reply receipt calibrate calibration tones passband binary payload local file endurance sustained paced"],
  ["mail", "Winlink email draft", "Comms", "winlink template compose message check-in supplies"],
  ["winlink-reader", "Read or reply to saved mail", "Comms", "email b2f b2 winlink messages grib files attachments"],
  ["fireball", "Fireball loopback", "Comms", "airtime modem compact receipt one second timing speed test wx2"],
  ["briefing", "Weather briefing", "Weather", "offline assistant forecast conditions"],
  ["dispatch", "Plan a weather request", "Dispatch", "saildocs grib winlink query airtime budget"],
  ["offline", "Off-grid toolkit", "Station", "saved wx2 inbox offline cache packets hf-rx"],
  ["space", "Space weather and propagation", "Space", "bands twilight solar paths radio muf"],
  ["weather", "Synoptic map and forecast", "Weather", "weather radar outlook conditions pressure"],
  ["locations", "Home and saved locations", "Station", "grid locator qth coordinates"],
  ["settings", "Station settings", "Station", "display units themes pressure devices pws"],
  ["preview", "X6100 display preview", "Station", "radio simulator screen"],
] as const;

export type ToolId = typeof tools[number][0];
export type CommsTool = Extract<ToolId, "mail" | "winlink-reader" | "fireball">;
export const networkPages = {
  exchange:"Exchange", transfer:"Files", "ip-node":"IP node", route:"Routing",
  "station-log":"Activity", profiles:"Profiles", node:"Node", speed:"Speed lab",
} as const;
export type NetworkPage = typeof networkPages[keyof typeof networkPages];

export function findTools(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return tools.filter(([, label, group, synonyms]) => {
    const text = [label, group, synonyms].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
}
