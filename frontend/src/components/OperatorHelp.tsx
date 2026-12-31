import { useEffect, useRef } from "react";
import { CircleHelp, X } from "lucide-react";
import type { AppMode } from "../types";
import "./operatorHelp.css";

interface Props {
  mode: AppMode;
  summary: string;
  packet: boolean;
  testStation: boolean;
  home: string;
  viewed: string;
  onLocations: () => void;
  onPws: () => void;
  onOffline?: () => void;
}

const guides = {
  weather: {
    title: "Weather",
    steps: [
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
      ["Try a message", "Enter simulates a transmission locally. No radio is keyed. Position beacons use Home."],
      ["Inspect a frame", "Open Packets and select a row to inspect its contents. The WX2 inbox holds saved weather reports."],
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
      ["Build a request", "Select an area, forecast hours and fields. Copy query copies the Saildocs text. Review in Comms stages it. Neither sends email."],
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
  const { mode, summary, home, viewed, packet, onLocations, onPws, onOffline } = props;
  const guide = packet && mode === "weather" ? guides.packet
    : packet && mode === "space" ? guides.packetSpace
    : guides[mode === "pws" ? "weather" : mode];
  const dialog = useRef<HTMLDialogElement>(null);
  const open = () => dialog.current?.showModal();
  const launch = (action: () => void) => {
    dialog.current?.close();
    action();
  };

  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.repeat || e.isComposing || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest("input, select, textarea, [role=textbox]"))) return;
      if (document.querySelector("dialog[open], .modal-backdrop")) return;
      e.preventDefault();
      open();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  const shortcuts = [
    ["1 / 2 / 3 / 4", "Weather / Comms / Space / Dispatch"],
    ["M", "Weather · Focus map or restore panels"],
    ["← / →", "Weather · Step through live forecast hours"],
    ["Space", "Weather · Play or pause the live forecast"],
    ["R", packet ? "Open the packet inbox" : "Refresh feeds"],
    ["L / P / O", "Locations / Local station / Off-grid"],
    ["X / T", "Preview the X6100 / Cycle themes"],
    ["? / Esc", "Open help / Close a dialog"],
  ];

  return <>
    <button type="button" className="chrome-btn help-launch" aria-haspopup="dialog" aria-keyshortcuts="?"
      aria-label="Help and keyboard shortcuts" title="Help and keyboard shortcuts (?)" onClick={open}>
      <CircleHelp size={14} aria-hidden="true" /><span>Help</span>
    </button>
    <dialog className="operator-help" ref={dialog} aria-labelledby="operator-help-title">
      <header>
        <CircleHelp size={16} aria-hidden="true" />
        <h2 id="operator-help-title">{guide.title} help</h2>
        <button className="chrome-btn" type="button" aria-label="Close help" onClick={() => dialog.current?.close()}><X size={15} /></button>
      </header>
      <div className="help-body">
        <section className="help-source" aria-label="Current weather source">
          <strong>{summary}</strong> · Home {home}{(packet || home !== viewed) && " · Viewing " + viewed}
          <p>{sourceHint(props)}</p>
        </section>
        <ol>
          {guide.steps.map(([label, text]) => <li key={label}><strong>{label}</strong><p>{text}</p></li>)}
        </ol>
        <details>
          <summary>Keyboard shortcuts</summary>
          <p>Close help before using a shortcut. When typing, shortcuts leave your text alone.</p>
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
      </div>
      <footer>
        <button className="chrome-btn" type="button" onClick={() => launch(onLocations)}>Home &amp; locations</button>
        <button className="chrome-btn" type="button" onClick={() => launch(onPws)}>Local station (PWS)</button>
        {onOffline && <button className="chrome-btn" type="button" onClick={() => launch(onOffline)}>Off-grid &amp; WX2</button>}
      </footer>
    </dialog>
  </>;
}
