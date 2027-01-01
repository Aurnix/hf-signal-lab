import { useEffect, useRef, useState } from "react";
import { CircleHelp, X } from "lucide-react";
import { ShortcutSetting, useStationShortcuts } from "../shortcuts";
import type { AppMode } from "../types";
import "./operatorHelp.css";
import { helpFor, manual, matchingTopics } from "../manual";

interface Props {
  mode: AppMode;
  summary: string;
  packet: boolean;
  testStation: boolean;
  home: string;
  viewed: string;
  onGuide: () => void;
  onLocations: () => void;
  onPws: () => void;
  onOffline?: () => void;
}

const guides = {
  weather: {
    title: "Weather",
    steps: [
      ["Get an overview", "Choose Overview to check source ages, alerts and forecast highlights. Select a highlight to jump to that hour."],
      ["Start with Easy mode", "Choose 7-day forecast and select a day for precipitation, gusts and daylight hours."],
      ["Inspect a place", "Click an empty spot on the map. Save QTH adds it to the directory without moving Home."],
      ["Compare hours", "Pick a forecast hour below the map. Valid is the time the forecast describes. Z means UTC."],
    ],
  },
  packet: {
    title: "Saved weather",
    steps: [
      ["Check the time", "Packet time tells you when the weather applies. Saved tells you when the file reached this workstation."],
      ["Read the snapshot", "Choose Packet readings in Easy mode. Saved packets omit the seven-day outlook and local alerts."],
      ["Compare another station", "Open the WX2 inbox and search by callsign or grid. Open in Weather changes the view while keeping Home."],
    ],
  },
  packetSpace: {
    title: "Space weather summary",
    steps: [
      ["Read the summary", "A dash marks a missing reading. Kp measures geomagnetic activity."],
      ["Check the source", "Saved packets lack the X-ray series needed for a current path estimate."],
      ["Resume updates", "Choose Return to live, then check the feed badge for solar flux, Kp and X-ray measurements."],
    ],
  },
  comms: {
    title: "Comms",
    steps: [
      ["Choose a peer", "Each peer keeps a separate draft. Shift+Enter starts a new line."],
      ["Test a WX2 frame", "Fireball → Try 1 second stages an offline example. Winlink draft prepares a template and Open B2F reads saved messages and drafts replies."],
      ["Try a message", "Enter simulates a transmission locally. No radio is keyed. Position beacons use Home."],
      ["Inspect a frame", "Open Packets and select a row to inspect its contents. The WX2 inbox holds saved weather reports."],
    ],
  },
  mail: {
    title: "Skywave Mail",
    steps: [
      ["Choose your station", "The station selector opens a separate local mailbox for each callsign. Your weather settings stay the same."],
      ["Compose", "Enter another station’s callsign, type a message or add a file, then queue it. Drafts save on this computer."],
      ["Exchange", "Use local profiles for simulations. Choose Files or an approved IP node for another computer. No radio is keyed."],
      ["Check Sent", "Delivered requires a matching receipt from the destination. Check the last hop label. Relay operators can read stored messages."],
    ],
  },
  channels: {
    title: "Skywave Channels",
    steps: [
      ["Join a channel", "Use the same community and channel names at each station. Both start in skywave/general."],
      ["Start a conversation", "Post a message, reply in a thread or mention @CALL. Use direct messages for one station."],
      ["Exchange history", "Local exchange shares missing posts from joined channels. On a file exchange choose which channels to share."],
      ["Check the time", "Last heard records a past exchange. Direct messages are addressed to one station and are unencrypted."],
    ],
  },
  space: {
    title: "Space & propagation",
    steps: [
      ["Pick a destination", "Click the world map or enter a four- or six-character grid locator such as FN42."],
      ["Trace the paths", "The solid cyan line takes the short way around Earth. The dashed orange line takes the long way."],
      ["Find shared twilight", "Open Twilight 24h. Gold columns show when both stations are near sunrise or sunset. Select a time to compare solar angles."],
      ["Compare bands", "MUF estimates the highest frequency the path can support. Actual reception also depends on local conditions."],
    ],
  },
  dispatch: {
    title: "WX Dispatch",
    steps: [
      ["Compare bulletins", "Open Bulletin reader and choose Try example, or select a catalog product. Star a section and refresh after a revision to see what changed."],
      ["Build a request", "Select an area, forecast hours and fields. Copy query copies the Saildocs text. Review in Comms stages it. Neither sends email."],
      ["Prepare a message", "Mail draft exports a Winlink Express template. Review the recipient and command in Express."],
      ["Budget airtime", "Set a time limit and reserve. If using Measured throughput, reserve only time outside the sample."],
      ["Try a local forecast", "Preview WX2 builds a compact weather packet from local GFS data. Choose Save to inbox to keep it."],
    ],
  },
};

const glossary = [
  ["QTH", "Station location. Home sets the position beacon and the Home area in Dispatch."],
  ["PWS", "Personal weather station. Its sensors can supply local surface readings."],
  ["METAR", "An airport weather observation. Its reporting time can differ from the forecast time."],
  ["GFS / HRRR", "Global and regional forecast models. Check the run time even when all target hours are cached."],
  ["GRIB / WX2", "GRIB carries gridded weather data. WX2 is the compact weather packet used here."],
  ["SNR / CRC", "SNR compares signal to noise. A CRC helps detect damaged data but cannot confirm the sender."],
];

function sourceHint({ summary, packet, testStation }: Props) {
  if (packet) return (summary === "SIMULATED" ? "This packet is a simulation. " : "You’re reading a saved packet. ")
    + "Home stays put. Return to live checks for fresh Home weather before switching.";
  if (testStation) return "A test station is contributing readings. In Local station, choose Clear Local PWS to stop the simulation.";
  switch (summary) {
    case "INIT": return "Waiting for the first weather response.";
    case "PARTIAL": return "Some products are missing or stale. Select the feed badge to check each source and time.";
    case "SYNC FAILED": return "The refresh failed. Check the previous reading’s time before using it.";
    case "STALE": return "Surface readings are out of date. Try Sync or check the saved weather in Off-grid.";
    case "NO SURFACE": return "Current surface readings are unavailable. A dash means the value is unknown.";
    default: return "Select the feed badge to see sources and observation times. The radio controls run in simulation.";
  }
}

export function OperatorHelp(props: Props) {
  const enabled = useStationShortcuts();
  const { mode, summary, home, viewed, packet, onLocations, onPws, onOffline } = props;
  const guide = packet && mode === "weather" ? guides.packet
    : packet && mode === "space" ? guides.packetSpace
    : guides[mode === "pws" ? "weather" : mode];
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [nested, setNested] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const results = matchingTopics(query);
  const article = results.find(t => t.id === selected) ?? (query.trim() ? results[0] : undefined);
  const choose = (id: string) => {
    setQuery("");
    setSelected(id);
  };
  const open = (id = "") => {
    if (dialog.current?.open) return;
    choose(id);
    setNested(!!document.querySelector("dialog[open],.modal-backdrop"));
    dialog.current?.showModal();
    search.current?.focus();
  };
  useEffect(() => {
    if (!dialog.current?.open) return;
    body.current?.scrollTo(0, 0);
    dialog.current.querySelector("nav [aria-current=true]")?.scrollIntoView({ block: "nearest" });
  }, [article, query, nested]);
  const launch = (action: () => void) => {
    dialog.current?.close();
    action();
  };

  useEffect(() => {
    let pointed: Element | null = null;
    const point = (e: PointerEvent) => { pointed = e.target instanceof Element ? e.target : null; };
    const shortcut = (e: KeyboardEvent) => {
      if (e.key === "F1" && !e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing) {
        // The device preview reserves F1–F5 for its soft keys.
        if (document.querySelector('[data-help="preview"]') && !dialog.current?.open) return;
        e.preventDefault();
        e.stopPropagation();
        const modal = document.querySelector("dialog[open],.modal-backdrop");
        const target = pointed?.isConnected && (!modal || modal.contains(pointed)) ? pointed : null;
        open(helpFor(target) || (modal && !modal.contains(document.activeElement) ? "" : helpFor(document.activeElement)) || helpFor(modal));
        return;
      }
      pointed = null;
      if (!enabled || e.key !== "?" || e.repeat || e.isComposing || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest("input, select, textarea, [role=textbox]"))) return;
      if (document.querySelector("dialog[open], .modal-backdrop")) return;
      e.preventDefault();
      open();
    };
    const explain = (e: Event) => open((e as CustomEvent<string>).detail);
    window.addEventListener("operator-help", explain);
    window.addEventListener("pointermove", point);
    window.addEventListener("keydown", shortcut, true);
    return () => {
      window.removeEventListener("operator-help", explain);
      window.removeEventListener("pointermove", point);
      window.removeEventListener("keydown", shortcut, true);
    };
  }, [enabled]);

  const shortcuts = [
    ["K", "Find tools, mail and Fireball"],
    ["F1", "Explain the pointed or focused control"],
    ["1 / 2 / 3 / 4", "Weather / Comms / Space / Dispatch"],
    ["5 / 6", "Skywave Mail / Channels"],
    ["B", "Weather briefing and offline assistant"],
    ["M", "Weather · Focus map or restore panels"],
    ["← / →", "Weather · Step through live forecast hours"],
    ["Space", "Weather · Play or pause the live forecast"],
    ["R", packet ? "Open the packet inbox" : "Refresh feeds"],
    ["L / P / O", "Locations / Local station / Off-grid"],
    ["X / T", "Preview the X6100 / Cycle themes"],
    ["? / Esc", "Open help / Close a dialog"],
  ];

  return <>
    <button type="button" className="chrome-btn help-launch" aria-haspopup="dialog" aria-keyshortcuts={enabled ? "?" : undefined}
      aria-label="Help and keyboard shortcuts" title="Help (?) · Point at a control and press F1" onClick={() => open()}>
      <CircleHelp size={14} aria-hidden="true" /><span>Help</span>
    </button>
    <dialog className="operator-help" ref={dialog} aria-labelledby="operator-help-title">
      <header>
        <CircleHelp size={16} aria-hidden="true" />
        <h2 id="operator-help-title">{guide.title} help</h2>
        <button className="chrome-btn" type="button" aria-label="Close help" onClick={() => dialog.current?.close()}><X size={15} /></button>
      </header>
      <div className="manual-tools">
        <input ref={search} className="input-field" type="text" aria-label="Search operator manual"
          placeholder="Search controls, settings or problems…" value={query}
          onChange={e => { setQuery(e.target.value); setSelected(""); }} />
        {query && <button className="chrome-btn" onClick={() => { choose(""); search.current?.focus(); }}>Clear</button>}
        <span role="status">{results.length} topics · Offline</span>
        {!nested && <button className="chrome-btn accent" onClick={() => launch(props.onGuide)}>Quick start</button>}
      </div>
      <div className="manual-grid">
      <nav aria-label="Manual topics">
        <button aria-current={!query.trim() && !article} onClick={() => choose("")}>Workspace overview</button>
        {results.map((t,i) => <div key={t.id}>
          {results[i-1]?.group !== t.group && <strong>{t.group}</strong>}
          <button aria-current={t === article} onClick={() => { setSelected(t.id); body.current?.focus(); }}>{t.title}</button>
        </div>)}
      </nav>
      <div className="help-body" tabIndex={-1} ref={body}>
        {article ? <article key={article.id}>
          <span className="manual-path">{article.where}</span>
          <h3>{article.title}</h3>
          <p>{article.purpose}</p>
          <ol>{article.steps.map(s => <li key={s}>{s}</li>)}</ol>
          <div className="help-source"><strong>Check</strong><p>{article.check}</p></div>
          <h4>Related topics</h4>
          {article.related.map(id => <button className="chrome-btn" key={id} onClick={() => choose(id)}>
            {manual.find(t => t.id === id)?.title}</button>)}
        </article> : query.trim() ? <>
          <h3>No matching topics</h3><p>Try one term such as battery, Winlink, airtime or twilight.</p>
          <button className="chrome-btn" onClick={() => { choose(""); search.current?.focus(); }}>Clear search</button>
        </> : <>
        <section className="help-source" aria-label="Current weather source">
          <strong>{summary}</strong> · Home {home}{(packet || home !== viewed) && " · Viewing " + viewed}
          <p>{sourceHint(props)}</p>
        </section>
        <p className="manual-tip">Point at a control or tab to it and press <kbd>F1</kbd> for help. In the X6100 preview, F1–F5 change pages.</p>
        <ol>
          {guide.steps.map(([label, text]) => <li key={label}><strong>{label}</strong><p>{text}</p></li>)}
        </ol>
        <details>
          <summary>Keyboard shortcuts</summary>
          <ShortcutSetting/>
          <p>Close help before using a shortcut. When typing, shortcuts leave your text alone.</p>
          <p>On a forecast chart, use the arrow keys to choose an hour and Space to pin it. Esc releases the pin.</p>
          <dl>{shortcuts.map(([key, text]) =>
            <div key={key}><dt><kbd>{key}</kbd></dt><dd>{text}</dd></div>
          )}</dl>
        </details>
        <details>
          <summary>Common terms</summary>
          <dl>{glossary.map(([term, text]) =>
            <div key={term}><dt>{term}</dt><dd>{text}</dd></div>
          )}</dl>
        </details>
        </>}
      </div>
      </div>
      {nested ? <footer>Press Esc to return to your open dialog.</footer> : <footer>
        <button className="chrome-btn" type="button" onClick={() => launch(onLocations)}>Home &amp; locations</button>
        <button className="chrome-btn" type="button" onClick={() => launch(onPws)}>Local station (PWS)</button>
        {onOffline && <button className="chrome-btn" type="button" onClick={() => launch(onOffline)}>Off-grid &amp; WX2</button>}
      </footer>}
    </dialog>
  </>;
}
