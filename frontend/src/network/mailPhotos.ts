import { photoCopy, photoName, photoRoom } from "./channelPhotoTools.ts";
import { fileError, respond } from "./mailModel.ts";
import type { Content, Message, Upload } from "./types.ts";

export interface MailPhoto { file: File; replace?: Upload }

// A filename or MIME hint only opens the picker. The shared decoder
// checks actual JPEG/PNG bytes and dimensions before any preview.
export function splitMailFiles(existing: Upload[], incoming: File[], photosOnly = false) {
  if (existing.length + incoming.length > 4) throw Error("Attach up to four files.");
  const files: File[] = [];
  const photos: MailPhoto[] = [];
  for (const file of incoming) {
    if (photosOnly || photoName(file.name) || /^image\/(?:jpe?g|png)$/i.test(file.type)) {
      if (file.size > 24 * 1048576) throw Error("Choose a JPEG or PNG file up to 24 MiB.");
      photos.push({ file });
    } else files.push(file);
  }
  // Only the chosen photo rendition counts toward the final 1 MiB limit.
  const remaining = photoRoom(existing) - files.reduce((sum, file) => sum + file.size, 0);
  if (remaining < 0 || (photos.length && !remaining))
    throw Error("Attachments must total 1 MiB or less. Leave space for photos.");
  return { files, photos };
}

export function mailWithPhoto(mail: Content, photo: MailPhoto, upload: Upload): Content {
  const files = [...(mail.files ?? [])];
  if (photo.replace) {
    const index = files.indexOf(photo.replace);
    if (index < 0) throw Error("The attachment changed. Select the photo again.");
    files[index] = photo.replace.data === upload.data ? photo.replace : upload;
  } else files.push(upload);
  const error = fileError(files);
  if (error) throw Error(error);
  return { ...mail, files };
}

// A mixed clipboard payload needs one explicit text insertion because
// preventDefault suppresses the browser's normal paste. Files alone must
// leave any selected text intact. Never read HTML or a dropped file's path.
export function pastedMailText(body: string, start: number, end: number, text: string) {
  const plain = text.replace(/\r\n?/g, "\n");
  if (!plain) return null;
  return { body: body.slice(0, start) + plain + body.slice(end), cursor: start + plain.length };
}

export const hfLimitExceeded = (wireBytes: number) => wireBytes > 32768;

export function originalPhotoReply(message: Message, me: string, index: number) {
  const file = message.files[index];
  if (message.trashed || message.sender === me || !file || !photoCopy(file.name)) return null;
  return {
    ...respond(message, me, false),
    body: "Could you send the full-resolution original for attachment " + (index + 1) + " if available?",
  };
}
