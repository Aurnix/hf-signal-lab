import type { HfRxMeta, SavedLocation } from "./types";

// A local archive can have the same coordinates and callsign as Home.
// Loading any packet is still a separate view, even on that same grid.
export function stationView(
  home: SavedLocation,
  viewed: SavedLocation,
  meta?: HfRxMeta | null,
) {
  const packet = meta?.active ? meta : null;
  const atHome = !packet && viewed.id === home.id;
  return {
    atHome,
    viewLabel: atHome ? "Home" : "Viewing",
    homeLabel: `${home.name} · ${home.grid}`,
    viewKey: packet ? `packet:${packet.packet_id}` : `station:${viewed.id}`,
  };
}

export function homeBeacon(callsign: string, home: SavedLocation) {
  return `DE ${callsign} QTH ${home.grid} (${home.lat.toFixed(4)}, ${home.lon.toFixed(4)}) SIGNAL LAB WX NODE`;
}
