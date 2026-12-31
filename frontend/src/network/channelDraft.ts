import type {Content, Draft, StationActions, Upload} from "./types.ts";
import {draftId, isDM, targetContent} from "./channelTools.ts";
import {newId} from "./shared.ts";

type DraftApi = Pick<StationActions,"saveDraft"|"deleteDraft"|"send">;

export function chatDrafts(drafts:Draft[],room:string,parent:string) {
  return drafts.filter(d=>(d.parent ?? "")===parent &&
    (isDM(room) ? d.kind==="dm" && d.to===room.slice(1) && !d.topic :
      d.kind==="post" && d.topic===room && !d.to));
}

// A remote send or delete can remove the last saved reference to a DM or
// reply. Keep the locally edited route visible until the writer is resolved.
export function visibleDrafts(saved:Map<string,Set<string>>,writers:Iterable<ChannelDraft>) {
  const rooms=new Map(saved);
  for (const w of writers) {
    if (!(w.dirty || w.saving || w.conflict || w.error)) continue;
    if (rooms.get(w.room)===saved.get(w.room)) rooms.set(w.room,new Set(saved.get(w.room)));
    rooms.get(w.room)!.add(w.parent);
  }
  return rooms;
}

export function channelWriter(writers:Map<string,ChannelDraft>,api:StationActions,room:string,parent:string) {
  const id = draftId(api.station.callsign,room,parent);
  const cached = writers.get(id);
  if (cached) {
    cached.reconnect(api);
    return cached;
  }
  const saved = chatDrafts(api.station.drafts,room,parent)[0];
  const next = new ChannelDraft(saved?.id ?? id,room,parent,api,saved);
  writers.set(id,next);
  return next;
}

// One writer per conversation keeps versioned saves in order, including
// while switching channels. A failed send retains its id for a safe retry.
export class ChannelDraft {
  body: string;
  files: Upload[];
  version: number;
  dirty = false;
  sending = false;
  saving = false;
  copying = false;
  conflict = false;
  error = "";
  private pending?: Promise<void>;
  private messageId?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private listener = () => {};
  private copyId?: string;
  private protecting = false;
  private protect = (event:BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };

  id: string;
  readonly room: string;
  readonly parent: string;
  private api: DraftApi;
  constructor(id: string, room: string, parent: string, api: DraftApi, initial?: Draft) {
    this.id = id;
    this.room = room;
    this.parent = parent;
    this.api = {saveDraft:api.saveDraft, deleteDraft:api.deleteDraft, send:api.send};
    this.body = initial?.body ?? "";
    this.files = initial?.files ?? [];
    this.version = initial?.version ?? 0;
  }

  reconnect(api: DraftApi) {
    // A station profile can be reopened with a new refresh callback. Keep
    // in-progress saves but don't retain entire previous station snapshots.
    this.api = {saveDraft:api.saveDraft, deleteDraft:api.deleteDraft, send:api.send};
  }

  requestOriginal(sender:string,index:number) {
    if (this.sending || this.saving || this.conflict || this.body || this.files.length) return false;
    this.edit("@"+sender+" Could you share the original photo for attachment "+(index+1)+" in this thread?");
    return true;
  }

  watch(listener: () => void) {
    this.listener = listener;
    return () => {
      this.listener = () => {};
      if (this.dirty && !this.sending && !this.conflict && !this.copying) void this.save().catch(() => {});
    };
  }

  private notify() {
    const protect = this.dirty || this.saving || this.sending || this.copying ||
      (this.conflict && !!(this.body || this.files.length));
    if (this.protecting!==protect && typeof window!=="undefined") {
      if (protect) window.addEventListener("beforeunload",this.protect);
      else window.removeEventListener("beforeunload",this.protect);
      this.protecting=protect;
    }
    this.listener();
  }

  // A failed response can arrive after the station has already committed the
  // send. Never treat that same message as a new draft or queue it twice.
  observe(drafts:Draft[], confirmedId?:string) {
    if (this.sending || this.saving || this.copying) return;
    if (this.messageId && confirmedId===this.messageId) {
      this.load();
      return;
    }
    if (this.copyId) {
      const copy = drafts.find(d=>d.id===this.copyId);
      if (copy) {
        this.copyId=undefined;
        if (this.matches(copy)) {
          this.load(copy);
          return;
        }
      }
    }
    if (this.conflict) return;
    const saved=drafts.find(d=>d.id===this.id);
    if (saved ? saved.version>this.version && (this.version>0 || this.dirty) : this.version>0) {
      if (saved && this.matches(saved)) {
        this.load(saved);
        return;
      }
      this.pause();
      this.notify();
    }
  }

  get pendingMessage() {return this.messageId;}

  private matches(draft:Draft) {
    const files=draft.files ?? [];
    return draft.body===this.body && files.length===this.files.length &&
      files.every((f,i)=>f.name===this.files[i].name && f.data===this.files[i].data);
  }

  private pause() {
    clearTimeout(this.timer);
    this.conflict = true;
  }

  private load(saved?:Draft) {
    clearTimeout(this.timer);
    this.id = saved?.id ?? this.id;
    this.body = saved?.body ?? "";
    this.files = saved?.files ?? [];
    this.version = saved?.version ?? 0;
    this.messageId = this.copyId = undefined;
    this.error = "";
    this.conflict = this.dirty = false;
    this.notify();
  }

  open(saved?:Draft, discard=false) {
    if (this.saving || this.sending || this.copying || ((this.conflict || this.dirty) && !discard))
      throw Error("Finish reviewing the current draft first.");
    if (saved && !chatDrafts([saved],this.room,this.parent).length)
      throw Error("Choose a draft from this conversation.");
    this.load(saved);
  }

  async keepBoth() {
    if (this.saving || this.sending || this.copying || (!this.body && !this.files.length))
      throw Error("Choose a draft with text or attachments.");
    clearTimeout(this.timer);
    this.copying=true;
    this.notify();
    try {
      // Keep the same create-only key across retries of an uncertain save.
      this.copyId ??= "chat-copy:"+newId();
      const copy = await this.api.saveDraft({...this.content(), id:this.copyId, version:0});
      this.load(copy);
    } catch (e) {
      this.error = "Copy not confirmed. " + (e as Error).message;
      throw e;
    } finally {
      this.copying=false;
      this.notify();
    }
  }

  edit(body: string, files = this.files) {
    if (this.sending || this.copying) return;
    this.body = body;
    this.files = files;
    this.messageId = this.copyId = undefined;
    this.dirty = true;
    this.error = "";
    clearTimeout(this.timer);
    if (!this.conflict) this.timer = setTimeout(() => void this.save().catch(() => {}), 550);
    this.notify();
  }

  private content(): Content {
    return {kind: isDM(this.room) ? "dm" : "post", ...targetContent(this.room,this.parent),
      body:this.body, files:this.files};
  }

  async save() {
    clearTimeout(this.timer);
    if (this.pending) await this.pending;
    if (this.conflict || this.copying) throw Error("Review the draft before saving.");
    if (!this.dirty) return;
    this.saving = true;
    this.notify();
    this.pending = this.write();
    try { await this.pending; }
    finally {
      this.pending = undefined;
      this.saving = false;
      this.notify();
    }
  }

  private async write() {
    try {
      while (this.dirty) {
        this.dirty = false;
        const content = this.content();
        if (content.body || content.files?.length) {
          const draft = await this.api.saveDraft({...content,id:this.id,version:this.version});
          this.version = draft.version;
        } else {
          if (this.version) await this.api.deleteDraft(this.id,this.version);
          this.version = 0;
        }
      }
      this.error = "";
    } catch (e) {
      this.dirty = true;
      if (/draft changed elsewhere|version conflict/i.test((e as Error).message)) this.pause();
      this.error = "Draft not saved. " + (e as Error).message;
      throw e;
    }
  }

  async submit() {
    if (this.conflict || this.copying) throw Error("Review the draft before sending.");
    if (this.sending || (!this.body.trim() && !this.files.length)) return;
    this.sending = true;
    this.notify();
    try {
      await this.save();
      this.messageId ??= newId();
      const message = await this.api.send({...this.content(), id:this.messageId,
        draft_id:this.id, draft_version:this.version});
      this.load();
      return message;
    } catch (e) {
      if (/draft changed elsewhere|version conflict/i.test((e as Error).message)) this.pause();
      if (!this.dirty) this.error = "Could not confirm send. " + (e as Error).message;
      throw e;
    } finally {
      this.sending = false;
      this.notify();
    }
  }
}
