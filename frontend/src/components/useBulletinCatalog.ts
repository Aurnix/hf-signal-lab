import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { updateBulletinCache } from "../bulletin";
import { acceptBulletin, newestHistory, readHistory, saveHistory, type BulletinHistory, type HistoryResult, type SectionPin } from "../bulletinHistory";
import { extractErrorMessage } from "../dispatch";
import { useWorkspaceRef, useWorkspaceState } from "../workspace";
import type { WinlinkCatalogItem } from "../types";

export interface BulletinState {
  history?: BulletinHistory;
  loading: boolean;
  error?: string;
  status?: HistoryResult["status"];
  temporary?: boolean;
  refreshed?: boolean;
}

// Keep a fallback for this app session if browser storage is disabled or full.
function restored(id: string, active?: BulletinState): BulletinState {
  const history = newestHistory(readHistory(id), active?.history);
  return {
    history, loading: false,
    temporary: history === active?.history && active?.temporary,
    error: history === active?.history ? active?.error : undefined,
  };
}

export function useBulletinCatalog() {
  const [catalog, setCatalog] = useState<WinlinkCatalogItem[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogErr, setCatalogErr] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useWorkspaceState<string | null>("dispatch.bulletinId", null);
  const session = useWorkspaceRef("dispatch.bulletins", new Map<string, BulletinState>());
  const [reader, setReader] = useState<BulletinState>(() =>
    selectedId ? restored(selectedId, session.current.get(selectedId)) : { loading: false });
  const [stars, setStars] = useState<Record<string, SectionPin | undefined>>({});
  const catalogSeq = useRef(0), productSeq = useRef(0);

  const loadCatalog = useCallback(async () => {
    const seq = ++catalogSeq.current;
    setCatalogLoading(true);
    setCatalogErr(null);
    try {
      const res = await api.winlinkCatalog();
      if (seq !== catalogSeq.current) return;
      const items = res.products || [];
      setCatalog(items);
      setStars(Object.fromEntries(items.map(({ id }) => [
        id, restored(id, session.current.get(id)).history?.pin,
      ])));
    } catch (e) {
      if (seq === catalogSeq.current) setCatalogErr(extractErrorMessage(e));
    } finally {
      if (seq === catalogSeq.current) setCatalogLoading(false);
    }
  }, [session]);

  const loadProduct = useCallback(async (id: string, refresh = false) => {
    const seq = ++productSeq.current;
    const prior = restored(id, session.current.get(id));
    setSelectedId(id);
    setReader({ history: prior.history, temporary: prior.temporary, loading: true });
    try {
      const res = await api.winlinkProduct(id, refresh);
      if (seq !== productSeq.current) return;
      if (res.id !== id) throw new Error("Unexpected bulletin returned. Refresh to retry.");
      setCatalog(items => updateBulletinCache(items, res));
      const current = newestHistory(readHistory(id), prior.history);
      const { history, status } = acceptBulletin(id, current, res);
      const temporary = !saveHistory(history);
      const error = status === "stale" ? res.error || "Could not retrieve a new copy."
        : status === "older" ? "The server returned an older copy." : undefined;
      const next = { history, status, loading: false, error, temporary, refreshed: refresh };
      session.current.set(id, next);
      setReader(next);
      setStars(prev => ({ ...prev, [id]: history.pin }));
    } catch (e) {
      if (seq !== productSeq.current) return;
      const failed = { ...prior, error: extractErrorMessage(e) };
      session.current.set(id, failed);
      setReader(failed);
    }
  }, [session, setSelectedId]);

  useEffect(() => {
    void loadCatalog();
    return () => { catalogSeq.current++; productSeq.current++; };
  }, [loadCatalog]);

  function pinSection(pin?: SectionPin) {
    if (!reader.history || reader.loading || !selectedId) return;
    const history = { ...reader.history, pin };
    const next = { ...reader, history, temporary: !saveHistory(history) };
    session.current.set(selectedId, next);
    setStars(prev => ({ ...prev, [selectedId]: pin }));
    setReader(next);
  }
  return { catalog, catalogLoading, catalogErr, loadCatalog, selectedId, loadProduct, reader, pinSection, stars };
}
