import { airtimeBudget, replyBytes, secondsFor } from "./airtime.ts";

export function viewHint(packet: boolean, summary: string, home: string, viewed: string) {
  if (packet) return (summary === "SIMULATED" ? "This packet is simulated." : "You’re viewing a saved packet.")
    + " Updates are paused, even if the two grids match. Return to live checks Home for fresh weather.";
  if (summary === "PWS SIM") return "A simulated personal weather station is contributing readings. Open PWS to inspect the test station.";
  if (summary === "INIT") return "The first weather report is still loading.";
  if (home !== viewed) return "The displayed report is for another grid. Check its location before using these readings for Home.";
  return "These grids match. A grid identifies an area, so two nearby stations can share one.";
}

// A fixed practice request using the same size and time estimates as Dispatch.
// No workspace state, weather files or network access are needed for the exercise.
export const practiceGrids = [0.25, 0.5, 1] as const;
export function practiceReply(grid: typeof practiceGrids[number]) {
  const area = { lat_min: 34, lat_max: 40, lon_min: -126, lon_max: -120 };
  const bytes = replyBytes(area, grid, 4, ["WIND", "PRMSL"]);
  const limit = 60, reserve = 10, rate = 600;
  const budget = airtimeBudget(limit, reserve, rate)!;
  const seconds = Math.ceil(secondsFor(bytes, rate)! + reserve);
  return { bytes, limit, reserve, rate, seconds, fits: bytes <= budget.capacity };
}
