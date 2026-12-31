import { createContext, useContext } from "react";
import type { StationActions } from "./types";

export const StationContext = createContext<StationActions | null>(null);
export function useStation(): StationActions {
  const value = useContext(StationContext);
  if (!value) throw new Error("Station view is missing its provider.");
  return value;
}
