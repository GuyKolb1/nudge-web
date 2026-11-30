# GetSheetDone for Gmail (Chrome extension)

Adds a **+ GetSheetDone** button (bottom left) while an email is open in Gmail. One click makes a task with the email's
subject, the sender, any text you selected, and a link back to the email. The email body is not copied.

## Install (once, Chrome / Edge / Brave on a computer)
1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and pick this `extension` folder.
3. Reload your Gmail tab.

## How it works
- The button hands the task to the GetSheetDone web page (https://guykolb1.github.io/nudge-web). The page must be unlocked
  to take it; if it is not open the extension opens it in a background tab. The page writes the task into your encrypted
  sync file, so it reaches the phone like any task added on the web.
- Until the page has taken the task, it waits in this browser's extension storage (unencrypted, at most 24 hours, then dropped).
  When the page confirms it is written to Drive, the task is removed from there.
- No server, no analytics. The extension reads only the open Gmail page and talks only to the GetSheetDone web page.
- Permissions: `storage`, plus Gmail and the GetSheetDone web page.
