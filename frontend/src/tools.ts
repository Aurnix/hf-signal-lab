// Only navigation actions belong here. Finding a tool must never submit a draft or run a trial.
export const tools = [
  ["mail", "Write an email", "Comms", "winlink draft templates compose message check-in supplies"],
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

export function findTools(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return tools.filter(([, label, group, synonyms]) => {
    const text = [label, group, synonyms].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
}
