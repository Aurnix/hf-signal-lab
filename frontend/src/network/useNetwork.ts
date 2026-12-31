import { useCallback, useEffect, useState } from "react";
import { stationRequest, type StationInfo } from "./api";
import { validCall } from "./shared";
import type { NetworkPage } from "../tools";

export interface Counts { mail: number; channels: number }
const none: Counts = {mail: 0, channels: 0};

export function unread(station: StationInfo): Counts {
  const joined = new Set(station.topics.filter(t=>t.joined).map(t=>t.topic));
  const counts = {...none};
  for (const m of station.messages) {
    if (m.read || m.trashed || m.archived || m.kind === "reaction" || (m.topic && !joined.has(m.topic))) continue;
    counts[m.kind === "mail" ? "mail" : "channels"]++;
  }
  return counts;
}

// Retain the active station across views. A home callsign change returns to that
// operator's own profile. No mailbox is created by a header count check.
export function useNetwork(homeCall: string, networkOpen: boolean) {
  const home = homeCall.trim().toUpperCase();
  const [selection, select] = useState({home: "", station: ""});
  const [dialog,setDialog] = useState<NetworkPage|null>(null);
  useEffect(()=>{ if (!networkOpen) setDialog(null); },[networkOpen]);
  const profile = selection.home === home ? selection.station : validCall(home) ? home : "";
  const [info, set] = useState({call:"", counts:none});
  const selectProfile = useCallback((station:string) => select({home,station}),[home]);
  const seen = useCallback((station: StationInfo) => {
    set({call:station.callsign, counts:unread(station)});
  },[]);
  useEffect(()=>{
    if (!profile || networkOpen || !["localhost","127.0.0.1","[::1]"].includes(window.location.hostname)) return;
    let cancel = false, running = false;
    const update = async () => {
      if (document.hidden || running) return;
      running = true;
      try {
        const counts = await stationRequest<Counts>(profile,"unread");
        if (!cancel) set(prev => prev.call===profile && prev.counts.channels===counts.channels &&
          prev.counts.mail===counts.mail ? prev : {call:profile,counts});
      } catch { /* Background counts must not interrupt the weather or radio desk. */ }
      finally { running = false; }
    };
    void update();
    const timer = window.setInterval(update, 20000);
    document.addEventListener("visibilitychange",update);
    return () => {
      cancel = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange",update);
    };
  },[profile,networkOpen]);
  return {profile,selectProfile,seen,dialog,setDialog,counts: info.call === profile ? info.counts : none};
}
