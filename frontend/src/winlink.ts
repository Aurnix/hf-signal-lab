export interface MessageDraft {
  to: string;
  subject: string;
  body: string;
}

export const blankMessage: MessageDraft = { to: "", subject: "", body: "" };

export function saildocsMessage(command: string): MessageDraft {
  return { to: "query@saildocs.com", subject: "GRIB", body: command };
}

// This exporter supports one ordinary Internet address or Winlink callsign.
// Do not silently expand a recipient list or accept an Express routing prefix.
export function oneRecipient(to: string) {
  if (/^[a-z0-9]{1,12}(?:-[a-z0-9]{1,4})?$/i.test(to)) return true;
  const [local, domain, extra] = to.split("@");
  if (!domain || extra !== undefined || local.length > 64 || to.length > 254) return false;
  if (!/^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*$/i.test(local)) return false;
  const labels = domain.split(".");
  return labels.length > 1 && labels.every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

export type TemplateResult = { text: string; error: null } | { text: null; error: string };

// Winlink Express text templates use Type, To, Cc, Subj, then Msg through EOF.
// Deliberately generate literal drafts only. Never expand tags or dispatch mail.
// https://winlink.org/content/winlink_express_message_templates
// https://ohd3ares.org/wp/?page_id=6278
export function expressTemplate(draft: MessageDraft, saildocs = false): TemplateResult {
  const fail = (error: string): TemplateResult => ({ text: null, error });
  const { to, subject, body } = draft;
  if (/[\r\n]/.test(to + subject)) return fail("To and Subject must each fit on one line.");
  if (!oneRecipient(to.trim())) return fail("Enter one callsign or email address in To.");
  if (!subject.trim()) return fail("Enter a subject.");
  if (!body.trim()) return fail("Enter a message.");
  if (saildocs && (/[\r\n]/.test(body) || !/^send gfs:[0-9.NSEW,|A-Z_]+$/.test(body))) {
    return fail("Check the area, hours and fields in Dispatch. Saildocs needs one GFS request line.");
  }
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  if ([to, subject, ...lines].some(line => /[^\x20-\x7e]/.test(line))) {
    return fail("Use printable ASCII for template export. You can also copy the original fields directly.");
  }
  if (/[<>]/.test(subject + body)) {
    return fail("Remove angle brackets to prevent Express from expanding template tags.");
  }
  if (lines.some(line => /^ *(?:type|to|cc|bcc|from|subj(?:ect)?|msg|def|form|attach(?:ment)?|seqinc|replyto) *:/i.test(line))) {
    return fail("A body line starts with a template command. Reword it or copy the original fields directly.");
  }
  const text = ["Type: Winlink", "To: " + to.trim(), "Cc:", "Subj: " + subject.trim(),
    "Msg: " + lines.join("\r\n")].join("\r\n");
  return { text: text.endsWith("\r\n") ? text : text + "\r\n", error: null };
}
