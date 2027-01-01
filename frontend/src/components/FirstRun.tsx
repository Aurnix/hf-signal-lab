import { useEffect, useRef, useState } from "react";
import { ArrowRight, ChevronLeft, Compass, House, MapPin, X } from "lucide-react";
import { practiceGrids, practiceReply, viewHint } from "../firstRun";
import "./firstRun.css";

interface Props {
  run: number;
  home: string;
  viewed: string;
  summary: string;
  packet: boolean;
  onLocations: () => void;
  onOverview: () => void;
  onEasy: () => void;
  onDispatch: () => void;
  onOffline: () => void;
}

const seenKey = "hf-signal-lab.quick-start.v1";
const steps = ["Location", "Weather", "Airtime", "Explore"];

export function FirstRun(props: Props) {
  const { run, home, viewed, summary, packet } = props;
  const [invite, setInvite] = useState(() => {
    try { return localStorage.getItem(seenKey) !== "1"; } catch { return true; }
  });
  const [step, setStep] = useState(0);
  const [answer, setAnswer] = useState("");
  const [grid, setGrid] = useState<typeof practiceGrids[number]>(0.5);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previousRun = useRef(run);
  const dismiss = () => {
    setInvite(false);
    try { localStorage.setItem(seenKey, "1"); } catch { /* dismissed for this session */ }
  };
  const start = () => {
    dismiss();
    setStep(0);
    setAnswer("");
    setGrid(0.5);
    dialog.current?.showModal();
    heading.current?.focus();
  };
  useEffect(() => {
    if (previousRun.current === run) return;
    previousRun.current = run;
    start();
  }, [run]);
  useEffect(() => {
    if (dialog.current?.open) heading.current?.focus();
  }, [step]);

  const launch = (action?: () => void) => {
    dialog.current?.close();
    action?.();
  };
  const reply = practiceReply(grid);
  const observed = packet ? "Packet time" : "Observed UTC";
  const received = packet ? "Received" : "Retrieved UTC";

  return <>
    {invite && <aside className="start-invite" aria-label="Quick start invitation">
      <Compass size={16} aria-hidden="true" />
      <b>New here?</b>
      <span>Read your first weather report and practice fitting a request into one minute.</span>
      <button className="chrome-btn" type="button" onClick={() => { dismiss(); props.onOverview(); }}>Try overview</button>
      <button className="chrome-btn" type="button" aria-haspopup="dialog" onClick={start}>
        Quick start <ArrowRight size={14} aria-hidden="true" />
      </button>
      <button className="chrome-btn" type="button" onClick={dismiss}
        aria-label="Dismiss quick start" title="Dismiss · Reopen Quick start from Help">
        <X size={14} aria-hidden="true" />
      </button>
    </aside>}
    <dialog className="start-guide" ref={dialog} aria-labelledby="start-heading">
      <header>
        <Compass size={17} aria-hidden="true" />
        <h2 id="start-heading" ref={heading} tabIndex={-1}>Quick start · Step {step + 1} of {steps.length}</h2>
        <button type="button" className="chrome-btn" aria-label="Close quick start" onClick={() => launch()}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <nav aria-label="Quick start steps">
        {steps.map((name, i) => <button key={name} type="button" className="chrome-btn"
          aria-current={step === i ? "step" : undefined} onClick={() => setStep(i)}>{name}</button>)}
      </nav>
      <section key={step}>
        {step === 0 && <>
          <h3>Whose weather is on screen?</h3>
          <p>Home sets your position for beacons and the Home area in Dispatch. Opening a saved weather packet changes the view and keeps Home in place.</p>
          <div className="start-grids">
            <div><House size={16} aria-hidden="true" /> Home <b>{home}</b></div>
            <div><MapPin size={16} aria-hidden="true" /> Viewing <b>{viewed}</b></div>
          </div>
          <p><strong>{summary}</strong> · {viewHint(packet, summary, home, viewed)}</p>
          <p className="start-tip">This tour uses your current station labels. You can practice here without changing your setup or sending anything.</p>
        </>}
        {step === 1 && <>
          <h3>How old is that reading?</h3>
          <p>In Weather, choose <strong>Easy mode</strong> and open {packet
            ? "Packet readings. Saved packets omit local alerts and the seven-day outlook."
            : "Conditions. Select a day in the 7-day forecast for gusts, precipitation and daylight."}</p>
          <p>Select the <strong>{summary}</strong> badge in the top bar for feed details. Z marks UTC, the same clock everywhere.</p>
          <div className="start-exercise">
            <b>Practice · Which time describes the weather?</b>
            <div className="start-choices">
              {[observed, received].map((label, i) => <button key={label} type="button" className="chrome-btn"
                aria-pressed={answer === label} onClick={() => setAnswer(label)}>{label} · {i ? "14:30Z" : "14:00Z"}</button>)}
            </div>
            <p role="status">{answer === observed ? "Correct. The weather report was already 30 minutes old when it arrived."
              : answer === received ? "14:30Z is when it arrived. The report describes conditions at 14:00Z."
              : "Choose a time to see what it means."}</p>
          </div>
        </>}
        {step === 2 && <>
          <h3>Fit a forecast into one minute</h3>
          <p>Estimate the time to receive wind and pressure for four forecast hours over a 6° × 6° area. A wider grid spacing gives less local detail and a smaller reply.</p>
          <div className="start-exercise">
            <b>Offline practice · {reply.rate} bits/s · {reply.reserve} s reserved for setup</b>
            <div className="start-choices" role="group" aria-label="Practice grid spacing">
              {practiceGrids.map(g => <button key={g} type="button" className="chrome-btn"
                aria-pressed={grid === g} onClick={() => setGrid(g)}>{g}°</button>)}
            </div>
            <div role="status">
              <b className={reply.fits ? "start-fit" : "start-over"}>{reply.fits ? "Within limit" : "Over limit"}</b>
              {" · ≈ "}{reply.bytes.toLocaleString()} bytes · {reply.seconds} s of {reply.limit} s
              <div className="start-meter" aria-hidden="true">
                <div style={{ width: Math.min(100, 100 * reply.seconds / reply.limit) + "%" }} />
              </div>
              <p>{reply.fits ? "That leaves about " + (reply.limit - reply.seconds) + " seconds to spare." : "Try a wider spacing to shorten the transfer."}</p>
            </div>
          </div>
          <p>Dispatch estimates the forecast file size. Actual speeds vary. Review in Comms stages the request locally. Sending email requires a separate mail client.</p>
        </>}
        {step === 3 && <>
          <h3>Where would you like to start?</h3>
          <p>Pick a workspace or select Done to stay where you are. Press <strong>?</strong> for Help and Quick start at any time outside a dialog or text field.</p>
          <div className="start-actions">
            <button type="button" className="chrome-btn" onClick={() => launch(props.onEasy)}>
              <strong>Open Easy mode</strong> {packet ? "Inspect this packet" : "Read conditions and forecasts"}
            </button>
            <button type="button" className="chrome-btn" onClick={() => launch(props.onLocations)}>
              <strong>Home &amp; locations</strong> Check your station grid
            </button>
            <button type="button" className="chrome-btn" onClick={() => launch(props.onDispatch)}>
              <strong>Open Dispatch</strong> Plan a weather request
            </button>
            <button type="button" className="chrome-btn" onClick={() => launch(props.onOffline)}>
              <strong>Off-grid &amp; WX2</strong> Inspect cached data and saved packets
            </button>
          </div>
        </>}
      </section>
      <footer>
        {step > 0 && <button type="button" className="chrome-btn" onClick={() => setStep(step - 1)}>
          <ChevronLeft size={14} aria-hidden="true" /> Back
        </button>}
        <button type="button" className="chrome-btn start-next" onClick={() => step + 1 < steps.length ? setStep(step + 1) : launch()}>
          {step + 1 < steps.length ? <>Next <ArrowRight size={14} aria-hidden="true" /></> : "Done"}
        </button>
      </footer>
    </dialog>
  </>;
}
