import { useCallback, useMemo } from "react";
import { PhotoPicker } from "./ChannelPhoto";
import { mailWithPhoto, type MailPhoto } from "./mailPhotos";
import { StationContext, useStation } from "./station";
import { validCall } from "./shared";
import type { Content, Upload } from "./types";
import "./channels.css";

interface Props {
  photo: MailPhoto;
  mail: Content;
  attach: (upload: Upload) => void;
  close: () => void;
}

export function MailPhotoPicker({ photo, mail, attach, close }: Props) {
  const api = useStation();
  const { estimate, station: { callsign } } = api;
  const files = useMemo(() => (mail.files ?? []).filter(f => f !== photo.replace), [mail.files, photo.replace]);
  // ChannelPhoto passes the proposed rendition as its last attachment.
  // Substitute the complete Mail envelope only for this dialog's estimate.
  const estimateMail = useCallback(async (candidate: Content) => {
    if (!validCall(mail.to ?? "") || mail.to === callsign)
      throw Error("Enter a destination callsign in Mail to see the estimate.");
    const upload = candidate.files?.[candidate.files.length - 1];
    if (!upload) throw Error("Select a photo first.");
    return estimate(mailWithPhoto(mail, photo, upload));
  }, [mail, photo, estimate, callsign]);

  return <StationContext.Provider value={{ ...api, estimate: estimateMail }}>
    <PhotoPicker file={photo.file} draft={{ room: "@" + (mail.to ?? ""), parent: mail.parent ?? "",
      body: mail.body, files }} attach={attach} close={close}/>
  </StationContext.Provider>;
}
