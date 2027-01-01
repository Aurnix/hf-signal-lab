import { ArrowRight, ArrowRightLeft, CheckCheck, CircleAlert, FilePenLine, MailOpen,
  RadioTower, Search, SquarePen, Send } from "lucide-react";
import { isDraft, label, peer, statusNames, when, type Folder, type Letter } from "./mailModel";
import { mailActions, mailTime, type MailAction } from "./mailActions";
import { useStation } from "./station";

const actions = {
  unread: {icon: MailOpen, label: "Read message"},
  issue: {icon: CircleAlert, label: "Review message"},
  draft: {icon: FilePenLine, label: "Resume draft"},
  queued: {icon: Send, label: "Review queued mail"},
  open: {icon: MailOpen, label: "Open message"},
};

export function MailTime({row}: {row: Letter}) {
  const stamp = mailTime(when(row));
  return <time dateTime={stamp.iso} title={stamp.full} aria-label={stamp.full}>{stamp.short}</time>;
}

function actionTitle({kind, count}: MailAction) {
  if (kind === "issue") return count === 1 ? "1 message needs attention" : count + " messages need attention";
  const noun = kind === "draft" ? "saved draft" : kind + " message";
  return count + " " + noun + (count === 1 ? "" : "s");
}

interface Props {
  groups: Record<Folder, Letter[]>;
  folder: Folder;
  rows: Letter[];
  filtered: boolean;
  busy: boolean;
  open: (row: Letter, folder: Folder) => void;
  compose: () => void;
  clearFilters: () => void;
}

export function MailOverview({groups, folder, rows, filtered, busy, open, compose, clearFilters}: Props) {
  const { station, sync } = useStation();
  const [next, ...more] = mailActions(groups, folder, rows, filtered);
  const first = !filtered && folder === "Inbox" && !Object.values(groups).some(group => group.length);
  const me = station.callsign;
  const call = next && peer(next.row, me);
  const alias = call && label(station.contacts, call);
  const Icon = next ? actions[next.kind].icon : filtered ? Search : MailOpen;
  return <section className="sm-welcome" aria-label="Mail overview">
    <div className="sm-overview">
      <div className="sm-local"><RadioTower aria-hidden/>Station mail <bdi>{me}</bdi></div>
      {first ? <>
        <h2>Your first station message</h2>
        <p>Drafts stay on this device. Check your exchange settings before queuing mail.</p>
        <div className="sm-start">
          <button disabled={busy} onClick={compose}>
            <SquarePen/><span><strong>Write a message</strong><small>Enter a callsign. Save a draft or queue it.</small></span><ArrowRight/>
          </button>
          <button disabled={busy} onClick={() => sync()}>
            <ArrowRightLeft/><span><strong>Review an exchange</strong><small>Choose a station and transfer method.</small></span><ArrowRight/>
          </button>
          <div><CheckCheck/><span><strong>Check Sent for a receipt</strong><small>A receipt confirms arrival at the destination.</small></span></div>
        </div>
      </> : next ? <>
        <h2>{next.kind === "open" ? (filtered ? "Matches in " : "Latest in ") + folder : actionTitle(next)}</h2>
        <div className="sm-next" data-kind={next.kind}>
          <div className="sm-next-meta">
            <Icon aria-hidden/>{isDraft(next.row) || next.row.sender === me ? "To" : "From"}
            <bdi>{call || "No recipient"}</bdi>
            <MailTime row={next.row}/>
          </div>
          {alias && alias !== call && <div className="sm-alias"><bdi>{alias}</bdi></div>}
          <h3>{next.row.priority === 2 && <CircleAlert className="sm-important" aria-label="High priority"/>}
            <bdi>{next.row.subject || "(No subject)"}</bdi></h3>
          {next.kind === "queued" && <p>In Outbox. Review its current delivery status.</p>}
          {next.kind === "issue" && !isDraft(next.row) && <p>{statusNames[next.row.status]} · Review options in Outbox.</p>}
          <button className="sm-primary" disabled={busy} onClick={() => open(next.row, next.folder)}>
            {actions[next.kind].label}<ArrowRight aria-hidden/>
          </button>
        </div>
        {more.map(item => {
          const ItemIcon = actions[item.kind].icon;
          return <button key={item.kind} className="sm-also" disabled={busy}
            onClick={() => open(item.row, item.folder)}>
            <ItemIcon/>{actionTitle(item)}<ArrowRight/>
          </button>;
        })}
      </> : <>
        <h2><Icon aria-hidden/>{filtered ? "No matches in " + folder : folder + " is empty"}</h2>
        {filtered ? <>
          <p>Try a callsign, subject or attachment name.</p>
          <button className="sm-primary" disabled={busy} onClick={clearFilters}>Clear filters</button>
        </> : <>
          <p>{folder === "Inbox" ? "Open an exchange to collect mail from another station." : "Select another folder or start a message."}</p>
          {folder === "Inbox"
            ? <button className="sm-primary" disabled={busy} onClick={() => sync()}><ArrowRightLeft/>Open exchange</button>
            : <button className="sm-primary" disabled={busy} onClick={compose}><SquarePen/>New message</button>}
        </>}
      </>}
    </div>
  </section>;
}
