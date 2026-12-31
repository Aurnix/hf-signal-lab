import { stationRequest } from "./api.ts";
import { validCall } from "./shared.ts";

// A review can authorize either one exchange or a 15-minute foreground
// session. The grant is kept only in this instance, never browser storage.
export interface LinkGrant { station:string; peer:string; session:string; expires_in:number }
export interface LinkReport {
  station:string; peer:string; sent_bytes:number; received_bytes:number; received:number;
  acked:number; relayed:number; receipts:number; duplicates:number;
  partial_files:number; partial_bytes:number; partial_total_bytes:number;
}
export interface LinkState {
  peer:string; until:number; polls:number; received:number; receipts:number; bytes:number; partial:number;
}
export const linkConfirmation=(station:string,peer:string)=>"LINK "+station+" -> "+peer+" 15 MIN";

type StopReason="stopped"|"expired"|"failed";
type Hooks={
  update:(state:LinkState)=>void;
  ended:(reason:StopReason)=>void;
  refresh:()=>void;
};
export class LiveLink {
  private active=true;
  private running=false;
  private due=0;
  private status:LinkState;
  private grant:LinkGrant;
  private hooks:Hooks;
  private clock:()=>number;
  private request:typeof stationRequest;

  constructor(grant:LinkGrant,hooks:Hooks,request=stationRequest,clock=Date.now) {
    if (!validCall(grant.station) || !validCall(grant.peer) || grant.station===grant.peer ||
        !/^[a-zA-Z0-9_-]{32}$/.test(grant.session) || grant.expires_in!==900) {
      throw Error("The IP link could not be started. Check the selected stations and review again.");
    }
    this.clock=clock; this.request=request;
    this.hooks=hooks; this.grant=grant;
    this.status={peer:grant.peer,until:this.clock()+grant.expires_in*1000,
      polls:0,received:0,receipts:0,bytes:0,partial:0};
  }

  snapshot() { return {...this.status}; }

  stop(reason:StopReason="stopped") {
    if (!this.active) return;
    this.active=false;
    const {station,peer,session}=this.grant;
    // Stop scheduling immediately. Revocation is best effort if the page
    // closes. The server has no polling loop and also enforces a deadline.
    void this.request(station,"mailbox_link_stop",{peer,session}).catch(()=>{});
    this.hooks.ended(reason);
  }

  async advance(visible:boolean) {
    if (!this.active) return;
    if (this.clock()>=this.status.until) return this.stop("expired");
    if (this.running || !visible || this.clock()<this.due) return;
    this.running=true;
    const {station,peer,session}=this.grant;
    try {
      const report=await this.request<LinkReport>(station,"mailbox_link_poll",{peer,session});
      if (!this.active) return;
      if (report.station!==station || report.peer!==peer) return this.stop("failed");
      if (this.clock()>=this.status.until) return this.stop("expired");
      const bytes=report.sent_bytes+report.received_bytes;
      this.status={...this.status,polls:this.status.polls+1,
        received:this.status.received+report.received, receipts:this.status.receipts+report.receipts,
        partial:report.partial_files, bytes:this.status.bytes+bytes};
      // Empty v1 Sync bundles are 26 bytes in each direction. Drain pending
      // data and return receipts promptly, then back off to 5 seconds.
      this.due=this.clock()+(bytes>52?1000:5000);
      this.hooks.update(this.snapshot());
      if (bytes>52) this.hooks.refresh();
    } catch { this.stop("failed"); }
    finally { this.running=false; }
  }
}
