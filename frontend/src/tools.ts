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
  ["overview", "Station overview", "Weather", "glance forecast highlights hourly temperature rain gusts sources freshness"],
  ["dispatch", "Plan a weather request", "Dispatch", "saildocs grib winlink query airtime budget smart fit gfs"],
  ["bulletins", "Bulletin reader", "Dispatch", "noaa catalog marine offshore high seas tropical space weather compare changes previous star zone revisions"],
  ["offline", "Off-grid toolkit", "Station", "saved wx2 inbox offline cache packets hf-rx field toolkit mission checklist gfs hrrr"],
  ["space", "Space weather and propagation", "Space", "bands twilight solar paths radio muf dx notebook"],
  ["weather", "Synoptic map and forecast", "Weather", "weather radar outlook conditions pressure metar history alerts layers gfs route planner passage"],
  ["locations", "Home and saved locations", "Station", "grid locator qth coordinates maidenhead icao city"],
  ["pws", "Personal weather station", "Station", "pws local sensor setup readings"],
  ["guide", "Quick start", "Help", "guide tour learn practice beginner setup"],
  ["settings", "Station settings", "Station", "display units themes pressure devices"],
  ["preview", "X6100 display preview", "Station", "radio simulator screen"],
] as const;

export type ToolId = typeof tools[number][0];
export type CommsTool = Extract<ToolId, "mail" | "winlink-reader" | "fireball">;
export const networkPages = {
  exchange:"Exchange", transfer:"Files", "ip-node":"IP node", route:"Routing",
  "station-log":"Activity", profiles:"Profiles", node:"Node", speed:"Speed lab",
} as const;
export type NetworkPage = typeof networkPages[keyof typeof networkPages];

// Names operators see in the app, including tools inside an existing workspace.
// Keep these separate from internal IDs (e.g. "mail" is a Winlink draft).
const names: Partial<Record<ToolId, string[]>> = {
  mailbox: ["mail", "mailbox", "inbox"],
  fireball: ["fireball"],
  dispatch: ["airtime", "airtime planner"],
  bulletins: ["bulletin", "bulletins", "bulletin comparison"],
  offline: ["wx2", "wx2 inbox"],
  space: ["band", "band planner"],
  weather: ["weather", "forecast", "gfs"],
  pws: ["pws"],
};

const normalize = (text: string) => text.toLowerCase().replace(/[\s-]+/g, " ").trim();

export function findTools(query: string) {
  const phrase = normalize(query);
  if (!phrase) return [...tools];
  const words = phrase.split(" ");
  function rank([id, label, group, synonyms]: typeof tools[number]) {
    const title = normalize(label);
    const aliases = names[id] ?? [];
    if (title === phrase) return 5;
    if (aliases.includes(phrase)) return 4;
    if ((" " + title + " ").includes(" " + phrase + " ")) return 3;
    const text = normalize([title, group, synonyms, ...aliases].join(" "));
    if (!words.every(word => text.includes(word))) return 0;
    const tokens = text.split(" ");
    return words.every(word => tokens.includes(word)) ? 2 : 1;
  }
  // Stable sort preserves catalog order when relevance is equal.
  return tools.map(tool => ({ tool, score: rank(tool) }))
    .filter(match => match.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(match => match.tool);
}
