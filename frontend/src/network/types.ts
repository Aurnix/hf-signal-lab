// All times are UTC Unix seconds. All IDs are lowercase hex except local draft ids.
export type Kind = "mail" | "dm" | "post" | "reaction";
export type Priority = 0 | 1 | 2;
export type Delivery = "received" | "queued" | "forwarded" | "delivered" | "published" | "expired" | "failed";
export interface Upload { name: string; data: string } // Base64 without a data: URL
export interface Content {
  kind: Kind;
  to?: string;
  topic?: string;
  parent?: string;
  subject?: string;
  body: string;
  priority?: Priority;
  files?: Upload[];
  ttl_days?: number;
  hop_limit?: number;
}
export interface Message extends Required<Omit<Content, "ttl_days" | "files">> {
  /** Local observation of the incoming message or the matching receipt. */
  arrival?: { peer:string; link:string; at:number };
  /** Last next-hop acknowledgment and number of distinct confirming peers. */
  handoff?: { peer:string; link:string; at:number; count:number };
  id: string;
  sender: string;
  created: number;
  expires: number;
  files: { name: string; size: number }[];
  hops: string[];
  status: Delivery;
  read: boolean;
  starred: boolean;
  archived: boolean;
  trashed: boolean;
  wire_bytes: number;
  delivered_at: number | null;
  error: string;
}
export interface Draft extends Content { id: string; updated: number; version: number }
export interface Contact { call: string; name: string; note: string; last_heard: number | null; saved: boolean }
export interface Topic { topic: string; description: string; joined: boolean }
export interface Station {
  callsign: string;
  revision: number;
  messages: Message[];
  drafts: Draft[];
  contacts: Contact[];
  topics: Topic[];
}
export interface Estimate { wire_bytes: number; chunks: number; seconds: number; mcs: number; snr_db: number; turnaround_ms: number }
export type Flags = Partial<Pick<Message, "read" | "starred" | "archived" | "trashed">>;
export type ExchangeTarget = Pick<Message, "to"> & { hop_limit?: number };
export interface StationActions {
  station: Station;
  send: (input: Content & {id?: string; draft_id?: string; draft_version?: number}) => Promise<Message>;
  saveDraft: (input: Content & {id: string; version?: number}) => Promise<Draft>;
  deleteDraft: (id: string, version?: number) => Promise<void>;
  flag: (ids: string[], flags: Flags) => Promise<void>;
  contact: (call: string, name: string, note?: string) => Promise<void>;
  forgetContact: (call: string) => Promise<void>;
  join: (topic: string, description?: string) => Promise<void>;
  leave: (topic: string) => Promise<void>;
  retry: (id: string) => Promise<void>;
  estimate: (input: Content) => Promise<Estimate>;
  fileUrl: (id: string, index: number) => string;
  sync: (destination?: ExchangeTarget) => void;
  openMail: (call: string) => void;
  openDM: (call: string) => void;
  target: string;
  stagedMail?: Content;
  clearTarget: () => void;
  notify: (text: string, tone?: "ok" | "err" | "info") => void;
}
