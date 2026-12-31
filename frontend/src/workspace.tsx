import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

// Scope drafts and working selections to one app instance. Inactive views
// release their map, timers and requests. Nothing here is written to disk.
const Workspace = createContext<Map<string, unknown> | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new Map<string, unknown>());
  return <Workspace.Provider value={store}>{children}</Workspace.Provider>;
}

// Keys must stay constant for the mounted lifetime of a view.
export function useWorkspaceState<T>(key: string, initial: T) {
  const store = useContext(Workspace);
  const state = useState<T>(() => store?.has(key) ? store.get(key) as T : initial);
  const value = state[0];
  useLayoutEffect(() => { store?.set(key, value); }, [key, store, value]);
  return state;
}

export function useWorkspaceRef<T>(key: string, initial: T) {
  const store = useContext(Workspace);
  const ref = useRef<T>(store?.has(key) ? store.get(key) as T : initial);
  useLayoutEffect(() => () => { store?.set(key, ref.current); }, [key, store]);
  return ref;
}
