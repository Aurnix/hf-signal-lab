import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRightLeft, CircleAlert, HardDrive, Plus, RadioTower } from "lucide-react";
import { useWorkspaceState } from "../workspace";
import { Mail } from "./Mail";
import { Channels } from "./Channels";
import { StationContext } from "./station";
import { errorText, newest, stationActions, stationRequest, type LinkSettings, type StationInfo, type StationSnapshot } from "./api";
import { unread } from "./useNetwork";
import { validCall } from "./shared";
import { Exchange } from "./Exchange";
import { useLiveLink, LivePanel } from "./LivePanel";
import type { Content, ExchangeTarget, StationActions } from "./types";
import type { NetworkPage } from "../tools";
import "./network.css";

type View = "mail" | "channels";
interface Props {
  profile: string;
  dialog: NetworkPage | null;
  setDialog: (page:NetworkPage|null) => void;
  selectProfile: (call: string) => void;
  seen: (station: StationInfo) => void;
  homeCall: string;
  mode: View;
  changeView: (mode: View) => void;
  notify: StationActions["notify"];
  compose: Content | null;
  onComposed: () => void;
}

export default function NetworkView({profile, selectProfile, seen, mode, notify, compose, onComposed, changeView, homeCall, dialog, setDialog}: Props) {
  const [data, setData] = useState<StationSnapshot | null>(null);
  const [failure, setFailure] = useState("");
  const [target, setTarget] = useState<{view:View; call:string} | null>(null);
  const [destination, setDestination] = useState<ExchangeTarget>();
  const [settings, setSettings] = useWorkspaceState<LinkSettings>("network.link." + profile,
    {snr_db: 20, turnaround_ms: 550});
  const [entry, setEntry] = useState("");
  const link = useRef(settings);
  link.current = settings;
  const revision = useRef<number>();
  const active = useRef(true);
  const request = useRef(0);
  const load = useCallback(async (open = false) => {
    if (!active.current) return;
    const id = ++request.current;
    try {
      const snapshot = await stationRequest<StationSnapshot>(profile,
        !profile ? "profiles" : open ? "open" : "state", open ? {} : {since: revision.current});
      if (!active.current) return;
      if (snapshot.station) revision.current = Math.max(revision.current ?? -1, snapshot.station.revision);
      setData(current => newest(current, snapshot, profile));
      if (id === request.current) setFailure("");
    } catch (err) {
      if (active.current && id === request.current) setFailure(errorText(err));
    }
  }, [profile]);
  useEffect(() => {
    active.current = true;
    void load(true);
    const update = () => { if (!document.hidden) void load(); };
    const timer = window.setInterval(update, 5000);
    document.addEventListener("visibilitychange", update);
    return () => {
      active.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [load]);
  const actions = useMemo(() => stationActions(profile, load, () => link.current), [profile, load, settings]);
  const live = useLiveLink(profile, load, notify);
  const clearTarget = useCallback(() => { setTarget(null); onComposed(); }, [onComposed]);
  const station = data?.station;
  useEffect(() => { if (station) seen(station); }, [station, seen]);
  if (!profile) return <div className="fn-start">
    <form onSubmit={e => { e.preventDefault(); if (validCall(entry)) selectProfile(entry.trim().toUpperCase()); }}>
      <RadioTower size={28}/><h1>Open your station</h1>
      <p>Use a callsign with 1–8 letters, numbers, / or -. This creates a local mailbox on this computer.</p>
      <label>Station callsign<input value={entry} onChange={e => setEntry(e.target.value.toUpperCase())} maxLength={8}/></label>
      <button disabled={!validCall(entry)}>Open station</button>
      {data?.profiles.map(call => <button key={call} type="button" onClick={() => selectProfile(call)}>{call}</button>)}
      {failure && <p role="alert">{failure}</p>}
    </form></div>;
  if (!station || !data) return <div className="fn-start" role="status">
    {failure ? <div><CircleAlert/><p>{failure}</p><button onClick={() => void load(true)}>Retry</button></div>
      : <span>Opening {profile}…</span>}</div>;
  const jump = (view: View, call: string) => { setTarget({view, call}); changeView(view); };
  const api: StationActions = {
    ...actions, station, notify,
    sync: selected => { setDestination(selected); setDialog("Exchange"); },
    openDM: call => jump("channels", call), openMail: call => jump("mail", call),
    target: mode === "mail" && compose ? ":compose" : target?.view === mode ? target.call : "",
    stagedMail: compose ?? undefined,
    clearTarget,
  };
  const queued = station.messages.filter(m => !m.trashed && (m.status === "queued" || m.status === "failed")).length;
  const waiting = station.messages.filter(m => !m.trashed && m.status === "forwarded").length;
  const count = queued + station.transit + station.receipts;
  const other = mode === "mail" ? "channels" : "mail";
  const unreadOther = unread(station)[other];
  return <StationContext.Provider value={api}>
    <div className="fn-bar">
      <span className="fn-brand"><RadioTower size={17}/>Fireball Network</span>
      <div className="fn-station">
        <select aria-label="Station profile" title="Local station profile" value={profile}
          onChange={e => e.target.value ? selectProfile(e.target.value) : setDialog("Profiles")}>
          {data.profiles.map(call => <option key={call} value={call}>{call}</option>)}
          <option value="">＋ New profile…</option>
        </select>
        <button title="Manage local profiles" aria-label="Manage local profiles" onClick={() => setDialog("Profiles")}><Plus size={16}/></button>
      </div>
      {!live.state && <span className="fn-local" title="Stored on this computer. No radio is keyed."><HardDrive size={14}/>Local{station.relay && " · Relay"}</span>}
      {failure && <button className="fn-warning" title={failure} onClick={() => void load(true)}><CircleAlert size={15}/>Retry</button>}
      <span className="fn-space"/>
      {!!unreadOther && <button className="fn-unread" onClick={() => changeView(other)}>{unreadOther} unread in {other === "mail" ? "Mail" : "Channels"}</button>}
      {waiting > 0 && <span className="fn-wait" title="Handed off, awaiting destination receipt">{waiting} unconfirmed</span>}
      <button className="fn-exchange" onClick={() => api.sync()} aria-haspopup="dialog">
        <ArrowRightLeft size={16}/>Exchange{count > 0 && <strong>{count}</strong>}
      </button>
    </div>
    {live.state && !dialog && <LivePanel {...live}/>}
    {mode === "mail" ? <Mail/> : <Channels/>}
    {dialog && <Exchange station={station} profiles={data.profiles} modem={data.modem} home={homeCall}
      destination={destination} live={live} initial={dialog} link={settings} setLink={setSettings} reload={load}
      close={() => { setDialog(null); setDestination(undefined); }}
      switchTo={call => { setDialog(null); selectProfile(call); }}/>}
  </StationContext.Provider>;
}
