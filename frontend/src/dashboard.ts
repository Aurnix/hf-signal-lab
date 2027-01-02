import type { DashboardPayload, StationReport } from "./types";

/** The ordinary JSON endpoint also works against older local servers. */
export async function readDashboard(response: Response, onStation: (report: StationReport) => void): Promise<DashboardPayload> {
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${await response.text()}`);
  if (!response.headers.get("content-type")?.includes("application/x-ndjson")) return response.json();
  if (!response.body) throw new Error("Empty dashboard response");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let station: StationReport | undefined;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) throw new Error("Dashboard refresh ended before completion");
      pending += decoder.decode(value, {stream: true});
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        const record = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (record.error) throw new Error(record.error);
        if (record.station && !station) {
          station = record.station as StationReport;
          onStation(station);
        } else if (record.dashboard) {
          const data = record.dashboard;
          if (station && station.location.id !== data.location.id) throw new Error("Station changed during refresh");
          if (!data.weather && !station) throw new Error("Missing station readings");
          return station ? {...data, weather: station.weather} : data;
        } else {
          throw new Error("Invalid dashboard update");
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
