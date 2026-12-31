import type { HfRxMapPin, HfRxPacketRecord } from "./types";

interface Snapshot {
  packets: HfRxPacketRecord[];
  pins: HfRxMapPin[];
}

interface Client {
  listHfRxPackets(): Promise<Snapshot>;
  deleteHfRxPacket(id: string): Promise<{ packets: HfRxPacketRecord[] }>;
}

export function packetTime(p?: HfRxPacketRecord) {
  const seconds = p?.qth?.timestamp;
  if (!seconds || !Number.isFinite(seconds) || seconds < 0 || seconds > 253402300799) return "Packet time unknown";
  return (p?.origin === "local_gfs" ? "GFS valid " : "Packet time ") + formatUtc(seconds * 1000);
}

export function formatUtc(ms: number) {
  if (!Number.isFinite(ms)) return "unknown";
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";
}

// One instance per running workstation. Requests outlive individual workspace views.
export function createInbox(client: Client) {
  let state = {
    packets: [] as HfRxPacketRecord[], pins: [] as HfRxMapPin[],
    loading: false, error: "", deleting: "", opening: "", loaded: false,
  };
  let generation = 0;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<typeof state>) => {
    state = { ...state, ...patch };
    listeners.forEach(fn => fn());
  };
  const refresh = async () => {
    const id = ++generation;
    update({ loading: true });
    try {
      const result = await client.listHfRxPackets();
      if (id !== generation) return;
      if (!Array.isArray(result.packets)) throw new Error("Missing packet list");
      const ids = new Set<string>();
      const packets = result.packets.filter(p => {
        if (!p?.id || ids.has(p.id)) return false;
        ids.add(p.id);
        return true;
      });
      const pins = (result.pins ?? []).filter(pin => ids.has(pin.packet_id));
      update({ packets, pins, loading: false, error: "", loaded: true });
    } catch {
      if (id === generation) update({ loading: false, error: state.loaded || state.packets.length
        ? "Refresh failed. Showing last known packets." : "Inbox unavailable. Retry the local connection." });
    }
  };
  const save = async <T extends { packet?: HfRxPacketRecord }>(request: Promise<T>) => {
    const result = await request;
    const packet = result.packet;
    if (packet?.id) {
      update({ packets: [packet, ...state.packets.filter(p => p.id !== packet.id)] });
      void refresh();
    }
    return result;
  };
  const remove = async (id: string, active: string | null) => {
    if (!id || active === id || state.deleting || state.opening === id || !state.packets.some(p => p.id === id)) return;
    update({ deleting: id });
    try {
      const result = await client.deleteHfRxPacket(id);
      if (result.packets.some(p => p.id === id)) throw new Error("Packet still in inbox");
      // Apply just this change. Other writes may have completed concurrently.
      update({ packets: state.packets.filter(p => p.id !== id), pins: state.pins.filter(p => p.packet_id !== id) });
      void refresh();
    } catch {
      update({ error: "Delete failed. Refresh the inbox to check the stored copy." });
    } finally { update({ deleting: "" }); }
  };
  return {
    getSnapshot: () => state,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    refresh, save, remove,
    setOpening: (opening: string) => update({ opening }),
  };
}
