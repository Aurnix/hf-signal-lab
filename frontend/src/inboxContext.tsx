import { createContext, useContext, useSyncExternalStore } from "react";
import { api } from "./api";
import { createInbox } from "./inbox";
import type { UnitSystem } from "./types";
import type { WeatherSource } from "./network/weather";

interface Settings {
  store: ReturnType<typeof createInbox>;
  active: string | null;
  open: (id: string) => void;
  units: UnitSystem;
  standalone?: boolean;
  weather?: WeatherSource;
  draftWeather?: (source: WeatherSource) => void;
}

export const InboxContext = createContext<Settings>({
  store: createInbox(api), active: null, open: () => {}, units: "imperial",
});

export function useInbox() {
  const settings = useContext(InboxContext);
  const { subscribe, getSnapshot } = settings.store;
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...settings, ...state };
}
