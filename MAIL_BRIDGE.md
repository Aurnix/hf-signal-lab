# Moving mail between Skywave and other clients

Use **Mail** to turn a saved message into a new station draft or to save a copy
for another client. Conversion runs locally. It needs no mail account, opens no
remote content and never starts a transfer.

## Import a file

1. Select the station that will own the draft. Open **Mail → Import mail**
   (the upload icon on narrow screens).
2. Choose one saved file. Check **To**, the subject, the plain-text body, the
   filenames and any warnings in **Review imported message**. **Cancel** leaves
   the current editor in place.
3. Choose **Create draft**. Skywave saves your previous draft before opening
   the new one. Fill in any missing fields, check priority and remove unwanted
   attachments. Use **Save & close** to return to Mail.
4. Only if you want to transfer the message, choose **Queue message**.
   It goes to the station's Outbox. Use **Exchange** separately. A Direct link
   acknowledgement is included in the one-way airtime estimate. The returning
   Network receipt takes additional airtime and confirms destination delivery.

| Input | What appears in the draft |
| --- | --- |
| `.eml` up to 2 MiB | One plain-text MIME body, the subject, priority from X-Priority and named attachments. HTML alternatives are ignored with a warning. HTML-only, nested messages and unsupported MIME structures are rejected. |
| `.b2` or `.b2f` up to 8 MiB | An assembled, uncompressed Winlink message with CRLF lines. Only GRIB files with matching names and signatures are carried over. Skywave assigns safe filenames and lists skipped files. |
| `.txt` up to 64 KiB | A literal, single-recipient Winlink text template exported by Skywave. Macros, template commands and attachment instructions are rejected. |

**Check the destination.** A single callsign, `K1ABC@winlink.org` or
`K1ABC@fireball.invalid` can become `K1ABC`. Skywave clears ambiguous email
destinations, recipient lists, unrelated Internet addresses and your own
callsign. Enter one station callsign in the editor. Imported mail originates
from your active station. Original sender identity, routing, expiry, thread
links and delivery receipts do not transfer into the draft.

## Save a copy

- **From an open message**, choose **Save .eml** below the body. The copy
  includes the original date, sender and destination, subject, priority,
  UTF-8 text and attached files.
- **From the composer**, open **Delivery options & export**. Choose
  **Save .eml** for text and files or **Winlink .txt · text only** for a
  printable ASCII template. The template requires a single destination,
  subject and body. Use EML for accented characters or attachments.

EML uses addresses such as `K1ABC@fireball.invalid`. These identify stations
in the saved copy and cannot route Internet mail. If using another client,
review the copy and replace the address there before sending. Treat downloads
as ordinary unencrypted files and open attachments only from trusted sources.

## If a file will not import

Check the decoded contents as well as the input file size. Station mail allows
a 180-byte subject, a 32 KiB body and up to four attachments totaling 1 MiB.
Filenames must be simple names up to 120 UTF-8 bytes with no path separators or
control characters. For complex email, save a plain-text version in the source
client and add the files manually. For Winlink radio captures, export the
assembled message from the original client first.
