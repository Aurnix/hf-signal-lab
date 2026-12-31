export type Dock = "compact" | "expanded" | "hidden";
export type Layout = {
  directory: boolean | "auto";
  conditions: boolean;
  left: number;
  right: number;
  split: number;
  dock: Dock;
};

export const standard: Layout = {
  directory: "auto", conditions: true, left: 274, right: 314, split: 60, dock: "compact"
};
export const presets: Record<string, Layout> = {
  Standard: standard,
  Forecast: { ...standard, directory: false, right: 344, split: 48, dock: "hidden" },
  Radio: { ...standard, directory: true, conditions: false, left: 322, dock: "expanded" },
};

// Easy dividers are temporary. The full desk still controls the waterfall in other workspaces.
export function weatherLayout(saved: Layout, easy: boolean, sizes: Partial<Pick<Layout, "right" | "split">>) {
  return easy ? { ...presets.Forecast, ...sizes } : saved;
}

export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export function restoreLayout(raw: string | null, compact: string | null): Layout {
  const fallback: Layout = { ...standard, dock: compact === "0" || compact === "false" ? "expanded" : "compact" };
  if (!raw) return fallback;
  try {
    const p = JSON.parse(raw);
    const size = (n: number, lo: number, hi: number, def: number) =>
      Number.isFinite(n) ? clamp(n, lo, hi) : def;
    return {
      directory: typeof p.directory === "boolean" ? p.directory : "auto",
      conditions: typeof p.conditions === "boolean" ? p.conditions : true,
      left: size(p.left, 252, 400, standard.left),
      right: size(p.right, 280, 440, standard.right),
      split: size(p.split, 40, 72, standard.split),
      dock: ["compact", "expanded", "hidden"].includes(p.dock) ? p.dock : fallback.dock,
    };
  } catch {
    return fallback;
  }
}

// Preserve the chart width first. An explicit two-rail choice still works
// at the native minimum, with a slightly narrower center.
export function geometry(p: Layout, width: number, focus: boolean) {
  const directory = !focus && (p.directory === "auto" ? width >= 1320 : p.directory);
  const conditions = !focus && p.conditions;
  const space = width - 16 - 9 * (Number(directory) + Number(conditions));
  const minCenter = Math.min(680, space - (directory ? 252 : 0) - (conditions ? 280 : 0));
  const budget = space - minCenter;
  const left = directory ? Math.min(p.left, budget - (conditions ? 280 : 0)) : 0;
  const right = conditions ? Math.min(p.right, budget - left) : 0;
  return {
    left, right, directory, conditions,
    leftLimit: Math.min(400, budget - right),
    rightLimit: Math.min(440, budget - left),
  };
}
