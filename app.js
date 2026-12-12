// Never run inside another site's frame (clickjacking). GitHub Pages cannot send a frame header, so the page checks itself.
if (window.top !== window.self) { document.documentElement.remove(); throw new Error("GetSheetDone does not run inside a frame."); }

// GetSheetDone web: end-to-end encrypted notes synced through the hidden GetSheetDone folder in Google Drive.
// Same vault + file format as the Android app (see app/.../sync in the nudge repo).
import * as C from "./crypto.js";

const CLIENT_ID = "268823083504-eeb2eh2mndmllongm0hsc13hshc2l30n.apps.googleusercontent.com";
// One permission only: GetSheetDone's own hidden folder in the user's Drive. Works for any Google account.
const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const DEVICE = "web";
const API = "https://www.googleapis.com";
const DAY = 86400000;

const $ = (id) => document.getElementById(id);
const state = {
  token: null, tokenExp: 0, tokenClient: null,
  key: null,               // AES CryptoKey (non-extractable). Asked again each browser session, unless "stay unlocked 24 hours" is on
  remembered: null,        // { key, exp } found in IndexedDB at page load
  remembering: false,      // true while the key is also stored for 24 hours
  notes: new Map(),        // uid -> note
  ownFileId: null,
  dirty: false,
  tab: "inbox",
  tags: new Map(),         // uid -> { uid, name, color, order, updatedAt, deleted }
  folders: new Map(),      // uid -> { uid, name, order, updatedAt, deleted } (your own folders; Inbox, Done and Hidden are built in)
  movePop: null,           // uid of the note whose "Move" menu is open
  filter: new Set(),       // tag uids picked in the filter row (any of them)
  updateFor: null,         // uid of the note whose "add update" box is open
  updateDraft: "",         // what is typed in it (kept while the list redraws)
  tagPopFor: null,         // uid of the note whose tag picker is open
  pendingAt: null, pendingLabel: null,
  pendingTags: new Set(),  // tags picked in the capture box before Save
  vault: null,             // { id, json } or null if none yet
  pendingAtts: [],         // attachments added in the capture box before Save: { meta, busy }
  blobIds: new Map(),      // attUid -> Drive file id
  ackIds: [],              // tasks taken from the Gmail extension, confirmed to it once written to Drive
};

// ---------- Gmail button (optional browser extension, see extension/) ----------
// The extension only talks to this page through window messages from this same origin. It hands over tasks (subject, sender, link)
// once the page is unlocked, and gets a confirmation after the task is written to Drive. The task id becomes the note id,
// so a task delivered twice is still one note.
const extSay = (type, extra = {}) => window.postMessage({ source: "gsd-page", type, ...extra }, location.origin);
function fromExtension(tasks) {
  if (!state.key || !Array.isArray(tasks)) return;
  const now = Date.now();
  let any = false;
  for (const t of tasks.slice(0, 50)) {
    if (!t || typeof t.id !== "string" || !/^[0-9a-f-]{36}$/.test(t.id) || typeof t.text !== "string") continue;
    const text = t.text.trim().slice(0, 4000);
    if (!text) continue;
    if (!state.notes.has(t.id)) {
      state.notes.set(t.id, { uid: t.id, text, createdAt: now, remindAt: null, done: false, doneAt: null, updatedAt: now, deleted: false, attachments: [], tags: [], folder: INBOX });
    }
    state.ackIds.push(t.id);
    any = true;
  }
  if (any) { state.tab = "inbox"; changed(); }
}
window.addEventListener("message", (e) => {
  if (e.source !== window || e.origin !== location.origin) return;
  const d = e.data;
  if (!d || d.source !== "gsd-extension") return;
  if (d.type === "hello") { if (state.key) extSay("ready"); }
  else if (d.type === "tasks") fromExtension(d.tasks);
});

// ---------- Google auth ----------
function initGoogle() {
  return new Promise((resolve) => {
    const ready = () => {
      state.tokenClient = google.accounts.oauth2.initTokenClient({ client_id: CLIENT_ID, scope: SCOPE, callback: () => {} });
      resolve();
    };
    if (window.google?.accounts?.oauth2) ready();
    else window.addEventListener("load", () => {
      const t = setInterval(() => { if (window.google?.accounts?.oauth2) { clearInterval(t); ready(); } }, 50);
    });
  });
}

/** silent = try without any Google screen (used when the page opens); it fails fast if Google needs a click. */
function getToken(silent = false) {
  if (state.token && Date.now() < state.tokenExp - 60000) return Promise.resolve(state.token);
  return new Promise((resolve, reject) => {
    const timer = silent ? setTimeout(() => reject(new Error("Silent sign-in timed out")), 8000) : null;
    state.tokenClient.callback = (r) => {
      clearTimeout(timer);
      if (r.error) return reject(new Error(r.error_description || r.error));
      state.token = r.access_token;
      state.tokenExp = Date.now() + r.expires_in * 1000;
      resolve(state.token);
    };
    state.tokenClient.error_callback = (e) => { clearTimeout(timer); reject(new Error(e.message || e.type || "Sign-in cancelled")); };
    state.tokenClient.requestAccessToken({ prompt: silent ? "none" : "" });
  });
}

// ---------- Stay unlocked for 24 hours (optional) ----------
// Only the derived AES key is kept, as a non-extractable CryptoKey in this browser's IndexedDB. The passphrase is never stored,
// and the key can be used by this page but cannot be read out or copied. It expires after 24 hours, and "Lock" removes it.
const REMEMBER_MS = DAY;
function openKv() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open("gsd-unlock", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function kv(mode, fn) {
  const db = await openKv();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("kv", mode);
      const req = fn(tx.objectStore("kv"));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
async function forgetUnlock() { try { await kv("readwrite", (s) => s.delete("unlock")); } catch { /* nothing stored */ } }
async function rememberUnlock(key) { try { await kv("readwrite", (s) => s.put({ key, exp: Date.now() + REMEMBER_MS }, "unlock")); state.remembering = true; } catch { /* private mode: just ask again next time */ } }
async function loadRemembered() {
  try {
    const v = await kv("readonly", (s) => s.get("unlock"));
    if (v && v.key && v.exp > Date.now()) return v;
    if (v) await forgetUnlock();
  } catch { /* none */ }
  return null;
}

// ---------- Drive (appDataFolder only) ----------
async function drive(path, opts = {}, retry = true) {
  const token = await getToken();
  const res = await fetch(API + path, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` } });
  if (res.status === 401 && retry) { state.token = null; return drive(path, opts, false); }
  if (!res.ok) throw new Error(`Google Drive error ${res.status}`);
  return res;
}
/** Every file in the hidden app folder (follows pages: attachments make the list long). */
async function listFiles() {
  const out = [];
  let page = "";
  do {
    const q = "/drive/v3/files?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(id,name,modifiedTime)" +
      (page ? "&pageToken=" + encodeURIComponent(page) : "");
    const json = await (await drive(q)).json();
    out.push(...(json.files || []));
    page = json.nextPageToken || "";
  } while (page);
  state.blobIds = new Map(out.filter((f) => f.name.startsWith("att-")).map((f) => [f.name.slice(4, -4), f.id]));
  return out;
}
const seenVersions = new Map(); // file id -> modifiedTime already merged
const download = async (id) => (await drive(`/drive/v3/files/${id}?alt=media`)).text();
async function createFile(name, content) {
  const boundary = "nudge" + Date.now();
  const meta = JSON.stringify({ name, parents: ["appDataFolder"] });
  const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--\r\n`;
  const res = await drive("/upload/drive/v3/files?uploadType=multipart&fields=id", {
    method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body,
  });
  return (await res.json()).id;
}
async function createBinary(name, bytes) {
  const boundary = "nudge" + Date.now();
  const meta = JSON.stringify({ name, parents: ["appDataFolder"] });
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
    bytes,
    `\r\n--${boundary}--\r\n`,
  ]);
  const res = await drive("/upload/drive/v3/files?uploadType=multipart&fields=id", {
    method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body,
  });
  return (await res.json()).id;
}
const downloadBytes = async (id) => new Uint8Array(await (await drive(`/drive/v3/files/${id}?alt=media`)).arrayBuffer());
async function deleteFile(id) {
  try { await drive(`/drive/v3/files/${id}`, { method: "DELETE" }); } catch { /* already gone */ }
}
const updateFile = (id, content) => drive(`/upload/drive/v3/files/${id}?uploadType=media`, {
  method: "PATCH", headers: { "Content-Type": "application/json; charset=UTF-8" }, body: content,
});

// ---------- Vault ----------
async function loadVaultInfo() {
  const files = await listFiles();
  const v = files.find((f) => f.name === "vault.json");
  state.vault = v ? { id: v.id, json: JSON.parse(await download(v.id)) } : null;
}

async function unlock(passphrase) {
  if (state.vault) {
    const { salt, iter, check } = state.vault.json;
    const key = await C.deriveKey(passphrase, C.unb64(salt), iter || C.ITERATIONS);
    let ok = false;
    try { ok = (await C.decrypt(key, check)) === C.CHECK_TEXT; } catch { ok = false; }
    if (!ok) throw new Error("That passphrase doesn't match your vault.");
    state.key = key;
  } else {
    const salt = C.newSalt();
    const key = await C.deriveKey(passphrase, salt);
    const vault = { v: 1, kdf: "PBKDF2-SHA256", iter: C.ITERATIONS, salt: C.b64(salt), check: await C.encrypt(key, C.CHECK_TEXT) };
    await createFile("vault.json", JSON.stringify(vault));
    state.key = key;
  }
}

// ---------- Sync ----------
function mergeOne(n) {
  const cur = state.notes.get(n.uid);
  if (!cur) state.notes.set(n.uid, n);
  else {
    // Rocket presses are never lost: the higher count wins, whichever side is newer.
    const rocketCount = Math.max(cur.rocketCount || 0, n.rocketCount || 0);
    if (n.updatedAt > cur.updatedAt) {
      // An older app sends no "prepared": keep ours.
      state.notes.set(n.uid, { ...n, attachments: unionAtts(cur.attachments, n.attachments), rocketCount, prepared: n.prepared ?? cur.prepared ?? false, folder: n.folder ?? cur.folder ?? INBOX });
    } else {
      cur.attachments = unionAtts(cur.attachments, n.attachments); // never lose a file added on the other device
      cur.rocketCount = rocketCount;
    }
  }
}

/** Merge attachment lists by attUid; a deletion on either side wins. */
function unionAtts(a = [], b = []) {
  const map = new Map();
  for (const x of [...(a || []), ...(b || [])]) {
    const prev = map.get(x.attUid);
    map.set(x.attUid, prev ? { ...prev, deleted: prev.deleted || x.deleted } : x);
  }
  return [...map.values()];
}

let syncing = false;
async function sync() {
  if (!state.key || syncing) return;
  syncing = true; setStatus("Syncing…");
  try {
    const files = await listFiles();
    for (const f of files.filter((f) => f.name.endsWith(".enc"))) {
      if (f.name === `${DEVICE}.enc`) state.ownFileId = f.id;
      if (f.modifiedTime && seenVersions.get(f.id) === f.modifiedTime) continue; // unchanged since last check
      const payload = JSON.parse(await C.decrypt(state.key, await download(f.id)));
      payload.notes.forEach(mergeOne);
      (payload.tags || []).forEach(mergeTag);
      (payload.folders || []).forEach(mergeFolder);
      seenVersions.set(f.id, f.modifiedTime);
    }
    if (state.dirty || !state.ownFileId) await writeOwn();
    setStatus(`Up to date · ${fmtTime(Date.now())}`);
    scheduleSheet();
  } catch (e) {
    setStatus("Sync problem: " + e.message, true);
  } finally {
    syncing = false; render();
    $("syncBtn").disabled = false; $("syncBtn").textContent = "Sync";
    if (state.dirty) setTimeout(sync, 300); // a change arrived while syncing
  }
}

async function writeOwn() {
  const cutoff = Date.now() - 30 * DAY;
  for (const [uid, n] of state.notes) if (n.deleted && n.updatedAt < cutoff) state.notes.delete(uid);
  for (const [uid, t] of state.tags) if (t.deleted && t.updatedAt < cutoff) state.tags.delete(uid);
  for (const [uid, f] of state.folders) if (f.deleted && f.updatedAt < cutoff) state.folders.delete(uid);
  const acks = state.ackIds.splice(0); // Gmail tasks in this write: confirmed to the extension only once Drive has them
  try {
    const payload = JSON.stringify({ v: 1, device: DEVICE, writtenAt: Date.now(), notes: [...state.notes.values()], tags: [...state.tags.values()], folders: [...state.folders.values()] });
    const enc = await C.encrypt(state.key, payload);
    if (state.ownFileId) await updateFile(state.ownFileId, enc);
    else state.ownFileId = await createFile(`${DEVICE}.enc`, enc);
  } catch (e) { state.ackIds.unshift(...acks); throw e; }
  state.dirty = false;
  if (acks.length) extSay("ack", { ids: acks });
}

/** The Sync button: a full two-way sync right now (re-reads every device file, then writes ours). */
function syncNow() {
  if (!state.key || syncing) return;
  $("syncBtn").disabled = true; $("syncBtn").textContent = "Syncing…";
  seenVersions.clear();    // re-read the phone's file even if it looks unchanged
  state.dirty = true;      // and write ours
  sync();
}

let saveTimer = null;
function changed() {
  state.dirty = true;
  render();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(sync, 600);
}

function upsert(uid, patch) {
  const n = state.notes.get(uid);
  state.notes.set(uid, { ...n, ...patch, updatedAt: Date.now() });
  changed();
}

// An update is one dated line at the end of the task text ("Update 15 Nov: ..."), same as on the phone.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function withUpdate(text, update) {
  const d = new Date();
  const line = `Update ${d.getDate()} ${MONTHS[d.getMonth()]}: ${update.trim().replace(/\s*\n\s*/g, " ")}`;
  return ((text || "").trimEnd() + "\n" + line).trim();
}

const URL_RE = /https?:\/\/[^\s<>"]+/gi;
/** Splits a line into plain text and clickable links (http and https only). Trailing . , ; : ! ? ) are left outside the link. */
function linkify(line) {
  const out = [];
  let last = 0;
  for (const m of line.matchAll(URL_RE)) {
    let url = m[0];
    const open = (s) => s.split("(").length - 1, close = (s) => s.split(")").length - 1;
    while (/[.,;:!?)\]'"]$/.test(url) && !(url.endsWith(")") && close(url) <= open(url))) url = url.slice(0, -1);
    let href;
    try { href = new URL(url).href; } catch { continue; }
    if (m.index > last) out.push(line.slice(last, m.index));
    const a = document.createElement("a");
    a.href = href; a.textContent = "\u{1F517} " + (new URL(href).hostname.replace(/^www\./, "") || "link"); a.title = url; a.className = "linktag"; a.dir = "ltr"; a.target = "_blank"; a.rel = "noopener noreferrer"; a.referrerPolicy = "no-referrer";
    out.push(a);
    last = m.index + url.length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

const UPDATE_LINE = /^(\s*Update(?: \d{1,2} [A-Za-z]{3,4})?:)( .*)?$/;
/** Shows the text; the "Update 15 Nov:" start of an update line is in italics. */
function setNoteText(el, value) {
  // One block per line, each with its own direction: a Hebrew line is RTL (aligned right) even when other lines are English.
  // An "Update 7 Dec:" line takes its direction from the words after the label.
  const strong = (s) => { const h = /[֐-׿؀-ۿ]/.exec(s), l = /[A-Za-z]/.exec(s); return h && (!l || h.index < l.index) ? "rtl" : l ? "ltr" : "auto"; };
  const blocks = value.split("\n").map((line) => {
    const div = document.createElement("div");
    const m = UPDATE_LINE.exec(line);
    if (!line) { div.appendChild(document.createElement("br")); return div; }
    if (!m) { div.dir = strong(line); div.append(...linkify(line)); return div; }
    const em = document.createElement("b"); em.textContent = m[1];
    div.dir = strong(m[2] || "");
    div.append(em, ...linkify(m[2] || ""));
    return div;
  });
  el.replaceChildren(...blocks);
}

// ---------- Folders ----------
// A note has one folder: "inbox" (no field = Inbox too, as an old app writes it), "hidden", or the uid of one of your own folders.
// Done is separate: a done note is listed in Done and keeps its folder for when it is restored. A note whose folder was
// deleted is shown in the Inbox. Folders sync like tags: last-writer-wins per folder, deletes are tombstones.
const INBOX = "inbox";
const HIDDEN = "hidden";
const RESERVED = ["inbox", "done", "hidden"];
function mergeFolder(f) {
  if (!f || !f.uid) return;
  const cur = state.folders.get(f.uid);
  if (cur && (f.updatedAt || 0) <= cur.updatedAt) return;
  state.folders.set(f.uid, { uid: f.uid, name: f.name || "", updatedAt: f.updatedAt || 0, deleted: !!f.deleted, order: f.order ?? cur?.order ?? 0 });
}
const activeFolders = () => [...state.folders.values()].filter((f) => !f.deleted)
  .sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
/** Where a note is listed (when open): "inbox", "hidden", or a live folder uid. */
function noteFolder(n) {
  const f = n.folder || INBOX;
  if (f === HIDDEN) return HIDDEN;
  const live = state.folders.get(f);
  return live && !live.deleted ? f : INBOX;
}
function putFolder(uid, patch) {
  state.folders.set(uid, { ...state.folders.get(uid), ...patch, updatedAt: Date.now() });
  changed();
}
/** Finds a folder by name or creates it at the end. Returns its uid, or null if the name is empty or built in. */
function findOrCreateFolder(name) {
  const clean = name.trim();
  if (!clean || RESERVED.includes(clean.toLowerCase())) return null;
  const all = activeFolders();
  const existing = all.find((f) => f.name.toLowerCase() === clean.toLowerCase());
  if (existing) return existing.uid;
  const uid = crypto.randomUUID();
  state.folders.set(uid, { uid, name: clean, updatedAt: Date.now(), deleted: false, order: all.reduce((m, f) => Math.max(m, f.order), -1) + 1 });
  state.dirty = true;
  return uid;
}
function moveFolder(uid, delta) {
  const list = activeFolders();
  const i = list.findIndex((f) => f.uid === uid), j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return;
  list.splice(j, 0, list.splice(i, 1)[0]);
  const now = Date.now();
  list.forEach((f, idx) => { if (f.order !== idx) state.folders.set(f.uid, { ...f, order: idx, updatedAt: now }); });
  changed();
}
/** Deleting a folder never deletes tasks: they go back to the Inbox. */
function deleteFolder(uid) {
  const now = Date.now();
  for (const [id, n] of state.notes) if (n.folder === uid) state.notes.set(id, { ...n, folder: INBOX, updatedAt: now });
  if (state.tab === uid) state.tab = "inbox";
  putFolder(uid, { deleted: true });
}

/** Tabs: Inbox, Done, Hidden, then your own folders, then the button that manages them. */
function renderTabs(groups) {
  if (!(state.tab in groups)) state.tab = "inbox";
  const tabs = [["inbox", "Inbox"], ["done", "Done"], ["hidden", "Hidden"], ...activeFolders().map((f) => [f.uid, f.name])];
  const buttons = tabs.map(([id, name]) => {
    const b = document.createElement("button");
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(id === state.tab));
    b.dataset.tab = id;
    b.append(name);
    if (id !== "done") { const s = document.createElement("span"); s.textContent = " " + groups[id].length; b.append(s); }
    b.onclick = () => { state.tab = id; render(); };
    return b;
  });
  const manage = document.createElement("button");
  manage.className = "manage"; manage.textContent = "Folders"; manage.title = "Add, rename, reorder or delete folders";
  manage.onclick = () => { renderFolderDialog(); $("folderDialog").showModal(); };
  $("tabs").replaceChildren(...buttons, manage);
}

/** Manage folders: order (arrows), rename, delete, add. */
function renderFolderDialog() {
  const folders = activeFolders();
  $("folderList").replaceChildren(...folders.map((f, i) => {
    const li = document.createElement("li");
    const name = document.createElement("input");
    name.value = f.name; name.dir = "auto"; name.setAttribute("aria-label", "Folder name");
    name.onchange = () => {
      const v = name.value.trim();
      const taken = RESERVED.includes(v.toLowerCase()) || folders.some((x) => x.uid !== f.uid && x.name.toLowerCase() === v.toLowerCase());
      if (!v || taken) { name.value = f.name; if (taken) setStatus("A folder with that name already exists", true); return; }
      if (v !== f.name) putFolder(f.uid, { name: v });
    };
    const btn = (label, title, onClick, disabled = false) => {
      const b = document.createElement("button");
      b.className = "ghost"; b.textContent = label; b.title = title; b.disabled = disabled; b.onclick = onClick;
      return b;
    };
    li.append(name,
      btn("↑", "Move up", () => moveFolder(f.uid, -1), i === 0),
      btn("↓", "Move down", () => moveFolder(f.uid, 1), i === folders.length - 1),
      btn("✕", "Delete folder", () => {
        if (confirm(`Delete the folder "${f.name}"? Its tasks go back to the Inbox. Nothing else is deleted.`)) deleteFolder(f.uid);
      }));
    return li;
  }));
  $("folderEmpty").hidden = folders.length > 0;
}

// ---------- Tags (same model as the phone: last-writer-wins per tag, deletes are tombstones) ----------
const PALETTE = ["#0E6B5C", "#C2410C", "#1D4ED8", "#7C3AED", "#B45309", "#BE185D", "#15803D", "#475569"];
const HASHTAG = /(?:^|(?<=\s))#(\p{L}[\p{L}\p{N}_-]*)/gmu;

function mergeTag(t) {
  if (!t || !t.uid) return;
  const cur = state.tags.get(t.uid);
  if (cur && (t.updatedAt || 0) <= cur.updatedAt) return;
  state.tags.set(t.uid, {
    uid: t.uid, name: t.name || "", color: t.color || PALETTE[7], updatedAt: t.updatedAt || 0, deleted: !!t.deleted,
    order: t.order ?? cur?.order ?? 0, // an older phone build sends no order: keep ours
  });
}
/** Tags in the order the user chose (then by name). */
const activeTags = () => [...state.tags.values()].filter((t) => !t.deleted)
  .sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
const noteTagIds = (n) => (Array.isArray(n.tags) ? n.tags : []);
const noteTags = (n) => { const ids = noteTagIds(n); return activeTags().filter((t) => ids.includes(t.uid)); };

function putTag(uid, patch) {
  state.tags.set(uid, { ...state.tags.get(uid), ...patch, updatedAt: Date.now() });
  changed();
}
/** Finds a tag by name (any case) or creates it at the end of the order. Returns its uid. */
function findOrCreateTag(name) {
  const clean = name.trim().replace(/^#/, "").trim();
  if (!clean) return null;
  const all = activeTags();
  const existing = all.find((t) => t.name.toLowerCase() === clean.toLowerCase());
  if (existing) return existing.uid;
  const uid = crypto.randomUUID();
  state.tags.set(uid, {
    uid, name: clean, color: PALETTE[all.length % PALETTE.length], updatedAt: Date.now(), deleted: false,
    order: all.reduce((m, t) => Math.max(m, t.order), -1) + 1,
  });
  state.dirty = true;
  return uid;
}
function moveTag(uid, delta) {
  const list = activeTags();
  const i = list.findIndex((t) => t.uid === uid), j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return;
  list.splice(j, 0, list.splice(i, 1)[0]);
  const now = Date.now();
  list.forEach((t, idx) => { if (t.order !== idx) state.tags.set(t.uid, { ...t, order: idx, updatedAt: now }); });
  changed();
}
function toggleNoteTag(uid, tagUid) {
  const ids = noteTagIds(state.notes.get(uid));
  upsert(uid, { tags: ids.includes(tagUid) ? ids.filter((x) => x !== tagUid) : [...ids, tagUid] });
}
function tagPill(t, { selected = null, small = false, onClick = null } = {}) {
  const el = document.createElement(onClick ? "button" : "span");
  el.className = "tag" + (small ? " small" : "");
  el.style.setProperty("--c", t.color);
  el.textContent = t.name; el.dir = "auto";
  if (selected !== null) el.setAttribute("aria-pressed", String(selected));
  if (onClick) { el.type = "button"; el.onclick = onClick; }
  return el;
}

/** Filter row above the list. Click to filter, click again to clear. More than one = any of them. */
function renderFilter() {
  const tags = activeTags();
  for (const uid of state.filter) if (!tags.some((t) => t.uid === uid)) state.filter.delete(uid); // deleted tag drops out
  const row = $("tagFilter");
  const kids = tags.map((t) => tagPill(t, { selected: state.filter.has(t.uid), onClick: () => {
    state.filter.has(t.uid) ? state.filter.delete(t.uid) : state.filter.add(t.uid); render();
  } }));
  if (state.filter.size) {
    const clear = document.createElement("button");
    clear.className = "chip"; clear.textContent = "Clear";
    clear.onclick = () => { state.filter.clear(); render(); };
    kids.unshift(clear);
  }
  const manage = document.createElement("button");
  manage.className = "ghost"; manage.textContent = tags.length ? "Edit tags" : "Add tags";
  manage.onclick = () => { renderTagDialog(); $("tagDialog").showModal(); };
  row.replaceChildren(...kids, manage);
}

/** Manage tags: order (arrows), rename, color, delete, add. */
function renderTagDialog() {
  const tags = activeTags();
  $("tagList").replaceChildren(...tags.map((t, i) => {
    const li = document.createElement("li");
    const dot = document.createElement("button");
    dot.className = "dot"; dot.style.background = t.color; dot.title = "Change color";
    dot.onclick = () => putTag(t.uid, { color: PALETTE[(PALETTE.indexOf(t.color.toUpperCase()) + 1) % PALETTE.length] });
    const name = document.createElement("input");
    name.value = t.name; name.dir = "auto"; name.setAttribute("aria-label", "Tag name");
    name.onchange = () => {
      const v = name.value.trim().replace(/^#/, "").trim();
      const taken = tags.some((x) => x.uid !== t.uid && x.name.toLowerCase() === v.toLowerCase());
      if (!v || taken) { name.value = t.name; if (taken) setStatus("A tag with that name already exists", true); return; }
      if (v !== t.name) putTag(t.uid, { name: v });
    };
    const btn = (label, title, onClick, disabled = false) => {
      const b = document.createElement("button");
      b.className = "ghost"; b.textContent = label; b.title = title; b.disabled = disabled; b.onclick = onClick;
      return b;
    };
    li.append(dot, name,
      btn("↑", "Move up", () => moveTag(t.uid, -1), i === 0),
      btn("↓", "Move down", () => moveTag(t.uid, 1), i === tags.length - 1),
      btn("✕", "Delete tag", () => {
        if (confirm(`Delete "${t.name}"? It is removed from every task. The tasks themselves stay.`)) putTag(t.uid, { deleted: true });
      }));
    return li;
  }));
}

// ---------- Time helpers (same rules as the phone) ----------
const pad = (n) => String(n).padStart(2, "0");
const fmtTime = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const dayName = (d) => d.toLocaleDateString("en-GB", { weekday: "short" });
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

function describe(ms) {
  const d = new Date(ms), now = new Date();
  const days = Math.round((startOfDay(d) - startOfDay(now)) / DAY);
  const t = fmtTime(ms);
  if (days === 0) return `today ${t}`;
  if (days === 1) return `tomorrow, ${dayName(d)} ${t}`;
  if (days === -1) return `yesterday ${t}`;
  if (days > 1 && days < 7) return `${dayName(d)} ${t}`;
  return `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}, ${t}`;
}

function quickOptions() {
  const now = new Date(), n = now.getTime(), h = now.getHours();
  const at = (dayOffset, hour) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hour, 0).getTime();
  const early = h < 5, late = h >= 20;
  const morning = { label: early ? "This morning" : "Tomorrow morning", at: at(early ? 0 : 1, 8) };
  const list = [];
  if (late) list.push(morning);
  list.push({ label: "In 15 min", at: n + 15 * 60000 }, { label: "In 1 hour", at: n + 3600000 }, { label: "In 3 hours", at: n + 3 * 3600000 });
  if (at(0, 19) - n >= 30 * 60000) list.push({ label: "This evening", at: at(0, 19) });
  if (!late) list.push(morning);
  list.push({ label: "Tomorrow same time", at: n + DAY });
  return list;
}

function chipButtons(onPick, selectedLabel) {
  const frag = document.createDocumentFragment();
  for (const o of quickOptions()) {
    const b = document.createElement("button");
    b.className = "chip"; b.textContent = o.label;
    b.setAttribute("aria-pressed", String(o.label === selectedLabel));
    b.onclick = () => onPick(o.label, o.at);
    frag.append(b);
  }
  const pick = document.createElement("button");
  pick.className = "chip"; pick.textContent = "Pick…";
  pick.setAttribute("aria-pressed", String(selectedLabel === "Pick…"));
  pick.onclick = () => onPick("Pick…", null);
  frag.append(pick);
  return frag;
}

// ---------- Private Google Sheet copy (optional, off by default) ----------
// When turned on (Sheet button), this page keeps a readable copy of the OPEN tasks in one Google Sheet in your own Drive,
// so a tool you choose (for example Claude, through your Google connection) can read them.
// - Separate, opt-in permission: drive.file. It lets this page touch only files it created itself, never your other files.
// - The sheet is created private: no sharing, no link. Nothing here ever shares it.
// - Only open tasks go in. Done, deleted and Hidden-folder tasks and attachments never do.
// - This copy is NOT end-to-end encrypted: Google can read it like any other file in your Drive. Turn it off to stop updates,
//   and delete the sheet in Drive to remove it.
// - It updates only while this page is open and unlocked (after each sync, at most once a minute when something changed).
const SHEET_SCOPE = "https://www.googleapis.com/auth/drive.file";
const SHEET_TAG = "\u{1F9E0}"; // 🧠
const SHEET_NAME = "GetSheetDone - open tasks";
const SHEET_PREF = "gsd-sheet"; // localStorage: { on: true, id } (only a file id, never task text)
const sheet = { client: null, token: null, exp: 0, busy: false, lastHash: "", lastAt: 0, timer: null, error: "" };

function sheetPref() { try { return JSON.parse(localStorage.getItem(SHEET_PREF) || "null"); } catch { return null; } }
function setSheetPref(v) { if (v) localStorage.setItem(SHEET_PREF, JSON.stringify(v)); else localStorage.removeItem(SHEET_PREF); }

function sheetToken(silent) {
  if (sheet.token && Date.now() < sheet.exp - 60000) return Promise.resolve(sheet.token);
  if (!sheet.client) sheet.client = google.accounts.oauth2.initTokenClient({ client_id: CLIENT_ID, scope: SHEET_SCOPE, callback: () => {} });
  return new Promise((resolve, reject) => {
    const timer = silent ? setTimeout(() => reject(new Error("needs a click")), 8000) : null;
    sheet.client.callback = (r) => {
      clearTimeout(timer);
      if (r.error) return reject(new Error(r.error_description || r.error));
      if (!google.accounts.oauth2.hasGrantedAllScopes(r, SHEET_SCOPE)) return reject(new Error("Google did not grant the file permission"));
      sheet.token = r.access_token; sheet.exp = Date.now() + r.expires_in * 1000;
      resolve(sheet.token);
    };
    sheet.client.error_callback = (e) => { clearTimeout(timer); reject(new Error(e.message || e.type || "Cancelled")); };
    sheet.client.requestAccessToken({ prompt: silent ? "none" : "" });
  });
}

async function sheetApi(path, opts = {}) {
  const res = await fetch(API + path, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${sheet.token}` } });
  if (res.status === 401) { sheet.token = null; throw new Error("Google sign-in for the sheet expired"); }
  if (!res.ok) throw new Error(`Google Drive error ${res.status}`);
  return res;
}

// A cell that starts with = + - @ (or a tab/return) would be read as a formula when Google imports the CSV. A leading space keeps it text.
const csvCell = (v) => {
  let t = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = " " + t;
  return `"${t.replace(/"/g, '""')}"`;
};
const two = (n) => String(n).padStart(2, "0");
const fmtLocal = (ms) => { if (!ms) return ""; const d = new Date(ms); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };
const readableText = (t) => (t || "").replace(/^\s*- \[ \] ?/gm, "☐ ").replace(/^\s*- \[[xX]\] ?/gm, "☑ ").trim();

function openTasksCsv() {
  const rows = [["Task", "Folder", "Tags", "Starred", "Reminder", "Created", "Last change", "Id"]];
  // Only open tasks with a tag whose name contains the brain symbol (Guy's choice, same rule as the phone).
  const open = [...state.notes.values()].filter((n) => !n.deleted && !n.done && noteFolder(n) !== HIDDEN)
    .filter((n) => noteTags(n).some((t) => (t.name || "").includes(SHEET_TAG)))
    .sort((a, b) => (!!b.isStarred - !!a.isStarred) || ((a.remindAt || Infinity) - (b.remindAt || Infinity)) || (b.createdAt - a.createdAt));
  for (const n of open) {
    const f = noteFolder(n);
    rows.push([readableText(n.text), f === INBOX ? "Inbox" : (state.folders.get(f)?.name || "Inbox"), noteTags(n).map((t) => t.name).join(", "),
      n.isStarred ? "Yes" : "", fmtLocal(n.remindAt), fmtLocal(n.createdAt), fmtLocal(n.updatedAt), n.uid]);
  }
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
}

/** Finds the sheet this page made before (drive.file sees only its own files), or makes a new private one. */
async function findOrCreateSheet(csv) {
  const pref = sheetPref();
  if (pref?.id) {
    try {
      const meta = await (await sheetApi(`/drive/v3/files/${pref.id}?fields=id,trashed`)).json();
      if (!meta.trashed) return meta.id;
    } catch { /* gone or no access: look again */ }
  }
  const q = encodeURIComponent(`name = '${SHEET_NAME}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`);
  const found = (await (await sheetApi(`/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`)).json()).files?.[0];
  if (found) return found.id;
  const boundary = "gsd" + crypto.randomUUID();
  const meta = JSON.stringify({ name: SHEET_NAME, mimeType: "application/vnd.google-apps.spreadsheet",
    description: "Private copy of open tasks, written by the GetSheetDone web page. Not encrypted. Do not share." });
  const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: text/csv; charset=UTF-8\r\n\r\n${csv}\r\n--${boundary}--`;
  const res = await sheetApi("/upload/drive/v3/files?uploadType=multipart&fields=id", {
    method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body,
  });
  return (await res.json()).id;
}

/** Writes the open tasks to the sheet now if they changed. silent = never show a Google screen. */
async function writeSheet(silent = true) {
  const pref = sheetPref();
  if (!pref?.on || !state.key || sheet.busy) return;
  const csv = openTasksCsv();
  const hash = csv.length + ":" + [...csv].reduce((h, c) => (h * 31 + c.codePointAt(0)) | 0, 7);
  if (hash === sheet.lastHash && pref.id) return;
  sheet.busy = true;
  try {
    await sheetToken(silent);
    const id = await findOrCreateSheet(csv);
    if (id !== pref.id) setSheetPref({ ...pref, id });
    else await sheetApi(`/upload/drive/v3/files/${id}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": "text/csv; charset=UTF-8" }, body: csv });
    sheet.lastHash = hash; sheet.lastAt = Date.now(); sheet.error = "";
  } catch (e) {
    sheet.error = e.message === "needs a click" ? "Paused: open Sheet and press Update now to sign in again." : e.message;
  } finally { sheet.busy = false; renderSheet(); }
}

/** Called after each sync: at most one write a minute. */
function scheduleSheet() {
  if (!sheetPref()?.on || sheet.timer) return;
  const wait = Math.max(0, 60000 - (Date.now() - sheet.lastAt));
  sheet.timer = setTimeout(() => { sheet.timer = null; writeSheet(true); }, wait);
}

function renderSheet() {
  const pref = sheetPref();
  $("sheetOn").checked = !!pref?.on;
  $("sheetNow").hidden = !pref?.on;
  const link = $("sheetLink");
  link.hidden = !pref?.id;
  if (pref?.id) link.href = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(pref.id)}/edit`;
  $("sheetState").textContent = sheet.busy ? "Updating…" : sheet.error ? sheet.error
    : !pref?.on ? "Off." : sheet.lastAt ? `Updated ${fmtTime(sheet.lastAt)}.` : "On.";
  $("sheetBtn").classList.toggle("on", !!pref?.on);
}

function wireSheet() {
  $("sheetBtn").onclick = () => { renderSheet(); $("sheetDialog").showModal(); };
  $("sheetClose").onclick = () => $("sheetDialog").close();
  $("sheetOn").onchange = async () => {
    if ($("sheetOn").checked) {
      setSheetPref({ ...(sheetPref() || {}), on: true });
      sheet.lastHash = "";
      await writeSheet(false); // this click may show Google's permission screen once
      if (sheet.error && !sheetPref()?.id) setSheetPref(null); // never got going: back to off
    } else {
      const pref = sheetPref();
      setSheetPref(pref?.id ? { on: false, id: pref.id } : null);
      sheet.error = "";
    }
    renderSheet();
  };
  $("sheetNow").onclick = () => { sheet.lastHash = ""; writeSheet(false); };
}

// ---------- UI ----------
function show(view) {
  for (const v of ["viewSignin", "viewUnlock", "viewApp"]) $(v).hidden = v !== view;
  $("lockBtn").hidden = view !== "viewApp";
  $("syncBtn").hidden = view !== "viewApp";
  $("sheetBtn").hidden = view !== "viewApp";
}
function setStatus(text, isError = false) {
  $("status").textContent = text;
  $("status").style.color = isError ? "var(--accent)" : "";
}

function renderCapture() {
  const chips = $("chips");
  chips.replaceChildren(chipButtons((label, at) => {
    if (state.pendingLabel === label) { state.pendingLabel = null; state.pendingAt = null; $("pickWrap").hidden = true; }
    else if (label === "Pick…") { state.pendingLabel = label; $("pickWrap").hidden = false; $("pickInput").focus(); }
    else { state.pendingLabel = label; state.pendingAt = at; $("pickWrap").hidden = true; }
    renderCapture();
  }, state.pendingLabel));
  const tags = activeTags();
  for (const uid of state.pendingTags) if (!tags.some((t) => t.uid === uid)) state.pendingTags.delete(uid);
  $("captureTags").replaceChildren(...tags.map((t) => tagPill(t, { selected: state.pendingTags.has(t.uid), onClick: () => {
    state.pendingTags.has(t.uid) ? state.pendingTags.delete(t.uid) : state.pendingTags.add(t.uid); renderCapture();
  } })));
  $("whenLine").hidden = !state.pendingAt;
  if (state.pendingAt) $("whenLine").textContent = `Reminds you ${describe(state.pendingAt)}`;
  $("saveBtn").disabled = !$("noteText").value.trim() && !state.pendingAtts.length;
}

function visibleNotes() {
  const q = $("search").value.trim().toLowerCase();
  let all = [...state.notes.values()].filter((n) => !n.deleted);
  if (q) all = all.filter((n) => n.text.toLowerCase().includes(q));
  if (state.filter.size) all = all.filter((n) => noteTagIds(n).some((id) => state.filter.has(id)));
  // Inbox = every open note, scheduled or not (same as the phone). Starred first, then newest first.
  // Open notes go to the list of their folder. Done notes are all in Done, whatever their folder.
  const groups = { inbox: [], done: [], hidden: [] };
  for (const f of activeFolders()) groups[f.uid] = [];
  for (const n of all.filter((n) => !n.done)) groups[noteFolder(n)].push(n);
  for (const k of Object.keys(groups)) {
    if (k === "done") groups.done = all.filter((n) => n.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
    else groups[k].sort((a, b) => (!!b.isStarred - !!a.isStarred) || (b.createdAt - a.createdAt));
  }
  return groups;
}

function render() {
  if ($("viewApp").hidden) return;
  renderFilter();
  if ($("tagDialog").open) renderTagDialog();
  if ($("folderDialog").open) renderFolderDialog();
  const groups = visibleNotes();
  renderTabs(groups);
  const list = $("list");
  const items = groups[state.tab];
  // Sync and the 30 s timer redraw the list. Never while a note is being typed in: that threw away the text and the focus.
  if (list.querySelector('.text[contenteditable="true"]')) return;
  // Emptying the list shrinks the page and the browser jumps to the top: keep the place the user was at.
  const y = window.scrollY;
  const keep = list.offsetHeight;
  list.style.minHeight = keep + "px";
  list.replaceChildren(...items.map(renderItem));
  window.scrollTo(0, y);
  list.style.minHeight = "";
  $("empty").hidden = items.length > 0;
  $("empty").textContent = state.filter.size ? "No tasks with these tags here."
    : { inbox: "Inbox zero.", done: "No completed notes yet.", hidden: "Nothing hidden. Use Move on a task to put it here." }[state.tab] || "This folder is empty. Use Move on a task to put it here.";
}

// The GetSheetDone rocket: copies the task and the agent's mission (same text as the phone) and opens Claude in a new tab,
// where the user pastes it. The text is never put in the address, so it does not land in the browser history.
// The rocket is a real link, so Chrome's right-click "Open link as <profile>" can open Claude in the work profile.
// The agent only prepares: it never sends, invites or shares.
function agentPrompt(note) {
  return `This is a task from my task app, GetSheetDone:\n\n"${note}"\n\n` +
    "Your mission: help me complete it. First work out what the task needs, using what you know about me " +
    "and my work, my earlier chats, my calendar, my email and my files.\n" +
    "- If it needs focus time: find a good slot and propose a calendar block.\n" +
    "- If it needs an email: write the draft so it is ready to send, and propose a 15 minute calendar slot " +
    "for me to review it before sending.\n" +
    "- If it needs a meeting: propose who, when and the agenda, written so I can create the invite myself.\n" +
    "- If it fits an existing meeting in the next 2 weeks: say which one and give me the line to add to the agenda.\n" +
    "- If it needs information: find it and show me where it came from.\n" +
    "- Anything else: give me the shortest plan to finish it and do the parts you can. If there is nothing " +
    "useful you can prepare, say so in one line.\n" +
    "Explain in a line what led you to each proposal. You prepare, I act: never send an email, invite anyone, " +
    "create or share a file, or pass my information to anyone else. Drafts in my own mailbox are fine. " +
    "A block on my own calendar with no other people needs my yes first.";
}

function launchAgent(note) {
  const prompt = agentPrompt(note);
  if (!navigator.clipboard) { setStatus("This browser cannot copy the task.", true); return; }
  navigator.clipboard.writeText(prompt).then(
    () => setStatus("Task copied. Paste it into Claude (Ctrl+V)."),
    () => setStatus("Could not copy the task.", true),
  );
}

// ---------- Focus timer (Pomodoro) ----------
// uid -> end time (ms). Kept in this browser only; a timer that ended while the page was closed is dropped.
const TIMER_KEY = "gsd-timers";
const timers = new Map();
try {
  for (const [uid, end] of Object.entries(JSON.parse(localStorage.getItem(TIMER_KEY) || "{}"))) if (end > Date.now()) timers.set(uid, end);
} catch { /* none */ }
const saveTimers = () => { try { localStorage.setItem(TIMER_KEY, JSON.stringify(Object.fromEntries(timers))); } catch { /* private mode */ } };
const fmtLeft = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
function updateTomato(li) {
  const end = timers.get(li.dataset.uid);
  const b = li.querySelector(".act-tomato");
  if (!b) return;
  b.querySelector(".tomato-t").textContent = end ? fmtLeft(end - Date.now()) : "";
  b.classList.toggle("running", !!end);
}
let timerFor = null; // the note whose dialog is open
function openTimerDialog(n) {
  timerFor = n;
  $("timerTask").textContent = (n.text || "").split("\n")[0].slice(0, 80);
  refreshTimerDialog();
  $("timerDialog").showModal();
}
function refreshTimerDialog() {
  const end = timerFor && timers.get(timerFor.uid);
  $("timerRunning").hidden = !end;
  $("timerPick").hidden = !!end;
  if (end) $("timerLeft").textContent = fmtLeft(end - Date.now());
}
function startTimer(minutes) {
  if (!timerFor || !(minutes > 0)) return;
  timers.set(timerFor.uid, Date.now() + Math.round(minutes * 60000));
  saveTimers();
  // Asked here, on the click, so the browser lets us show the notification at the end.
  try { if (window.Notification && Notification.permission === "default") Notification.requestPermission(); } catch { /* ignore */ }
  $("timerDialog").close();
  document.querySelectorAll(".item").forEach(updateTomato);
}
function stopTimer() {
  if (timerFor) { timers.delete(timerFor.uid); saveTimers(); }
  $("timerDialog").close();
  document.querySelectorAll(".item").forEach(updateTomato);
}
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.35, 0.7].forEach((t) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.2, ctx.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.3);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.3);
    });
  } catch { /* no sound */ }
}
function timerTick() {
  const now = Date.now();
  for (const [uid, end] of [...timers]) {
    if (end > now) continue;
    timers.delete(uid); saveTimers();
    const n = state.notes.get(uid);
    const title = "Focus time is up";
    const body = ((n?.text || "").split("\n")[0] || "").slice(0, 80);
    beep();
    setStatus(`${title}: ${body}`);
    try { if (window.Notification && Notification.permission === "granted") new Notification(title, { body }); } catch { /* ignore */ }
  }
  document.querySelectorAll(".item").forEach(updateTomato);
  if ($("timerDialog").open) refreshTimerDialog();
}
setInterval(timerTick, 1000);
document.addEventListener("click", (e) => {
  if (e.target.closest?.("#timerDialog .timer-close")) $("timerDialog").close();
  const m = e.target.closest?.("#timerPick [data-min]");
  if (m) startTimer(Number(m.dataset.min));
});
document.addEventListener("submit", (e) => {
  if (e.target.id === "timerOther") { e.preventDefault(); startTimer(Number($("timerOtherMin").value)); $("timerOtherMin").value = ""; }
});
document.addEventListener("click", (e) => { if (e.target.id === "timerStop") stopTimer(); });

function renderItem(n) {
  const li = $("itemTpl").content.firstElementChild.cloneNode(true);
  if (n.done) li.classList.add("done");
  const text = li.querySelector(".text");
  setNoteText(text, n.text || activeAtts(n).map((a) => a.name).join(", "));
  const meta = li.querySelector(".meta");
  if (n.done) meta.textContent = n.doneAt ? `Done ${describe(n.doneAt)}` : "Done";
  else if (n.remindAt != null) {
    const overdue = n.remindAt < Date.now();
    meta.textContent = (overdue ? "Overdue · " : "") + describe(n.remindAt);
    if (overdue) meta.classList.add("overdue");
  } else meta.textContent = `Added ${describe(n.createdAt)}`;

  li.querySelector(".notetags").replaceChildren(...noteTags(n).map((t) => tagPill(t, { small: true })));
  const star = li.querySelector(".act-star");
  star.textContent = n.isStarred ? "★" : "☆";
  star.classList.toggle("on", !!n.isStarred);
  star.setAttribute("aria-label", n.isStarred ? "Unstar" : "Star");
  star.onclick = () => upsert(n.uid, { isStarred: !n.isStarred });
  const rocket = li.querySelector(".act-rocket");
  if (n.done || !(n.text || "").trim()) rocket.remove();
  else {
    // The number next to the rocket: how many times it was pressed for this task.
    rocket.querySelector(".rocket-n").textContent = n.rocketCount > 0 ? String(n.rocketCount) : "";
    // Click opens Claude in this profile (the link itself). Right-click copies too, for "Open link as".
    // The count is saved a moment later, so the list redraw never gets in the way of the link.
    const press = () => { launchAgent(n.text); setTimeout(() => upsert(n.uid, { rocketCount: (n.rocketCount || 0) + 1 }), 300); };
    // A plain click opens the Claude desktop app (claude:// link). Shift-click, Ctrl-click or middle-click keep the claude.ai web link.
    rocket.onclick = (e) => {
      press();
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      window.location.href = "claude://claude.ai/new";
    };
    rocket.oncontextmenu = press;
  }
  // Focus timer (Pomodoro): per task, kept only in this browser (nothing is synced).
  li.dataset.uid = n.uid;
  const tomato = li.querySelector(".act-tomato");
  if (n.done) tomato.remove();
  else { tomato.onclick = () => openTimerDialog(n); updateTomato(li); }
  // Green = Claude prepared this task, only your own step is left.
  if (n.prepared && !n.done) { li.classList.add("prepared"); meta.textContent = "Ready for you · " + meta.textContent; }

  // Quick update: a one-line box under the note. Enter adds it as the task's last line, Esc closes.
  const updateBtn = li.querySelector(".act-update");
  if (n.done) updateBtn.remove();
  else updateBtn.onclick = () => { state.updateFor = state.updateFor === n.uid ? null : n.uid; state.updateDraft = ""; render(); };
  if (state.updateFor === n.uid && !n.done) {
    const box = document.createElement("input");
    box.type = "search"; box.className = "updatebox"; box.placeholder = "What changed? Enter adds it"; box.dir = "auto";
    box.value = state.updateDraft;
    box.oninput = () => { state.updateDraft = box.value; };
    box.onkeydown = (e) => {
      if (e.key === "Escape") { state.updateFor = null; state.updateDraft = ""; render(); return; }
      if (e.key !== "Enter") return;
      const t = box.value.trim();
      state.updateFor = null; state.updateDraft = "";
      if (t) upsert(n.uid, { text: withUpdate(n.text, t) }); else render();
    };
    li.querySelector(".body").append(box);
    setTimeout(() => { if (box.isConnected) box.focus(); }, 0);
  }

  // Tag picker for this note: toggle existing tags or type a new one. Stays open while you pick.
  li.querySelector(".act-tags").onclick = () => { state.tagPopFor = state.tagPopFor === n.uid ? null : n.uid; render(); };
  if (state.tagPopFor === n.uid) {
    const pop = document.createElement("div");
    pop.className = "tagpop";
    const ids = noteTagIds(n);
    pop.append(...activeTags().map((t) => tagPill(t, { selected: ids.includes(t.uid), onClick: () => toggleNoteTag(n.uid, t.uid) })));
    const input = document.createElement("input");
    input.type = "search"; input.placeholder = "New tag, then Enter"; input.dir = "auto";
    input.onkeydown = (e) => {
      if (e.key !== "Enter") return;
      const id = findOrCreateTag(input.value);
      if (id && !ids.includes(id)) toggleNoteTag(n.uid, id);
    };
    const close = document.createElement("button");
    close.className = "ghost"; close.textContent = "Close";
    close.onclick = () => { state.tagPopFor = null; render(); };
    pop.append(input, close);
    li.querySelector(".body").append(pop);
  }

  renderAtts(li.querySelector(".atts"), activeAtts(n), (att) => removeAttachment(n.uid, att));
  const fileIn = document.createElement("input");
  fileIn.type = "file"; fileIn.multiple = true; fileIn.hidden = true;
  fileIn.onchange = () => { attachTo(n.uid, [...fileIn.files]); fileIn.value = ""; };
  li.append(fileIn);
  li.querySelector(".act-attach").onclick = () => fileIn.click();
  makeDropZone(li, (files) => attachTo(n.uid, files));

  const check = li.querySelector(".check");
  check.setAttribute("aria-label", n.done ? "Restore" : "Mark done");
  check.onclick = () => upsert(n.uid, n.done ? { done: false, doneAt: null } : { done: true, doneAt: Date.now() });

  li.querySelector(".act-delete").onclick = () => {
    if (!confirm("Delete this note everywhere?")) return;
    for (const a of activeAtts(n)) { const id = state.blobIds?.get(a.attUid); if (id) deleteFile(id); }
    upsert(n.uid, { deleted: true, text: "", attachments: (n.attachments || []).map((a) => ({ ...a, deleted: true })) });
  };

  li.querySelector(".act-edit").onclick = (e) => {
    const editing = text.isContentEditable;
    if (editing) {
      const value = text.innerText.trim();
      text.contentEditable = "false"; e.target.textContent = "Edit";
      if (value && value !== n.text) upsert(n.uid, { text: value }); else render();
    } else {
      text.contentEditable = "true"; e.target.textContent = "Done editing";
      text.textContent = n.text || ""; // plain while typing
      text.focus();
    }
  };

  const moveBtn = li.querySelector(".act-move");
  if (n.done) moveBtn.remove();
  else moveBtn.onclick = () => {
    const body = li.querySelector(".body");
    const existing = body.querySelector(".popover");
    if (existing) { existing.remove(); return; }
    const pop = document.createElement("div");
    pop.className = "popover";
    const cur = noteFolder(n);
    const choices = [[INBOX, "Inbox"], [HIDDEN, "Hidden"], ...activeFolders().map((f) => [f.uid, f.name])];
    pop.append(...choices.map(([id, name]) => {
      const b = document.createElement("button");
      b.className = "chip"; b.textContent = (id === cur ? "✓ " : "") + name; b.disabled = id === cur;
      b.onclick = () => upsert(n.uid, { folder: id });
      return b;
    }));
    const input = document.createElement("input");
    input.type = "search"; input.placeholder = "New folder, then Enter"; input.dir = "auto";
    input.onkeydown = (e) => {
      if (e.key !== "Enter") return;
      const id = findOrCreateFolder(input.value);
      if (id) upsert(n.uid, { folder: id });
      else setStatus("Pick another folder name", true);
    };
    pop.append(input);
    body.append(pop);
    input.focus();
  };

  li.querySelector(".act-remind").onclick = () => {
    const body = li.querySelector(".body");
    const existing = body.querySelector(".popover");
    if (existing) { existing.remove(); return; }
    const pop = document.createElement("div");
    pop.className = "popover";
    pop.append(chipButtons((label, at) => {
      if (label === "Pick…") {
        const input = document.createElement("input");
        input.type = "datetime-local";
        input.onchange = () => input.value && upsert(n.uid, { remindAt: new Date(input.value).getTime(), done: false, doneAt: null });
        pop.replaceChildren(input); input.focus();
      } else upsert(n.uid, { remindAt: at, done: false, doneAt: null });
    }));
    if (n.remindAt != null) {
      const clear = document.createElement("button");
      clear.className = "chip"; clear.textContent = "No reminder";
      clear.onclick = () => upsert(n.uid, { remindAt: null });
      pop.append(clear);
    }
    body.append(pop);
  };
  return li;
}

function saveNote() {
  // #word in the text becomes a tag and leaves the text (same as the phone).
  const raw = $("noteText").value.trim();
  const names = [...raw.matchAll(HASHTAG)].map((m) => m[1]);
  const stripped = raw.replace(HASHTAG, "").split("\n").map((l) => l.replace(/ {2,}/g, " ").trimEnd()).join("\n").trim();
  const useTags = names.length > 0 && (stripped.length > 0 || state.pendingAtts.length > 0); // only #tags: keep as text
  const text = useTags ? stripped : raw;
  const tags = [...new Set([...state.pendingTags, ...(useTags ? names.map(findOrCreateTag).filter(Boolean) : [])])];
  if (state.pendingAtts.some((p) => p.busy)) { setStatus("Still uploading attachments…"); return; }
  const atts = state.pendingAtts.map((p) => p.meta);
  if (!text && !atts.length) return;
  const now = Date.now();
  const uid = crypto.randomUUID();
  state.notes.set(uid, { uid, text, createdAt: now, remindAt: state.pendingAt, done: false, doneAt: null, updatedAt: now, deleted: false, attachments: atts, tags, folder: INBOX });
  state.pendingAtts = [];
  renderPending();
  $("noteText").value = "";
  state.pendingAt = null; state.pendingLabel = null; $("pickWrap").hidden = true;
  state.pendingTags.clear();
  state.tab = "inbox";
  renderCapture();
  changed();
  $("noteText").focus();
}

// ---------- Attachments ----------
// Each file is its own Drive file att-<attUid>.bin: 12-byte IV + AES-GCM ciphertext (same vault key as notes).
// Google sees only a random id and ciphertext. Name, type and size live inside the encrypted note.
const MAX_FILE = 10 * 1024 * 1024;
const PHOTO_MAX_PX = 2048;
const activeAtts = (n) => (n.attachments || []).filter((a) => !a.deleted);
const urlCache = new Map(); // attUid -> object URL (decrypted, memory only)

/** Photos: resized to 2048 px JPEG (drops location data). Other files: up to 10 MB as they are. */
async function prepareFile(file) {
  const isPhoto = file.type.startsWith("image/") && !["image/gif", "image/svg+xml"].includes(file.type);
  if (isPhoto) {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
      const scale = Math.min(1, PHOTO_MAX_PX / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
      const base = (file.name || "photo").replace(/\.[^.]+$/, "") || "photo";
      return { name: base + ".jpg", mime: "image/jpeg", bytes: new Uint8Array(await blob.arrayBuffer()) };
    } catch { /* not decodable: treat as a normal file */ }
  }
  if (file.size > MAX_FILE) throw new Error(`${file.name}: file too large (max 10 MB)`);
  return { name: file.name || "file", mime: file.type || "application/octet-stream", bytes: new Uint8Array(await file.arrayBuffer()) };
}

/** Encrypts + uploads the blob first, then returns the metadata (so the phone never sees a missing file). */
async function uploadFile(file) {
  const f = await prepareFile(file);
  const attUid = crypto.randomUUID();
  const id = await createBinary(`att-${attUid}.bin`, await C.encryptBytes(state.key, f.bytes));
  state.blobIds.set(attUid, id);
  urlCache.set(attUid, URL.createObjectURL(new Blob([f.bytes], { type: f.mime })));
  return { attUid, name: f.name, mime: f.mime, size: f.bytes.length, sha256: await C.sha256Hex(f.bytes), addedAt: Date.now(), deleted: false };
}

async function attachTo(uid, files) {
  for (const file of files) {
    try {
      setStatus(`Uploading ${file.name}…`);
      const meta = await uploadFile(file);
      const n = state.notes.get(uid);
      upsert(uid, { attachments: [...(n.attachments || []), meta] });
      setStatus("Attached " + meta.name);
    } catch (e) { setStatus(e.message, true); }
  }
}

function addPending(files) {
  for (const file of files) {
    const p = { meta: { attUid: "", name: file.name, mime: file.type }, busy: true };
    state.pendingAtts.push(p);
    renderPending();
    uploadFile(file).then((meta) => { p.meta = meta; p.busy = false; })
      .catch((e) => { state.pendingAtts = state.pendingAtts.filter((x) => x !== p); setStatus(e.message, true); })
      .finally(() => { renderPending(); renderCapture(); });
  }
  renderCapture();
}

function renderPending() {
  renderAtts($("pendingAtts"), state.pendingAtts.map((p) => ({ ...p.meta, busy: p.busy })), (att) => {
    const id = state.blobIds.get(att.attUid);
    if (id) deleteFile(id);
    state.pendingAtts = state.pendingAtts.filter((p) => p.meta.attUid !== att.attUid);
    renderPending(); renderCapture();
  });
}

function removeAttachment(uid, att) {
  const n = state.notes.get(uid);
  const id = state.blobIds.get(att.attUid);
  if (id) deleteFile(id);
  upsert(uid, { attachments: (n.attachments || []).map((a) => (a.attUid === att.attUid ? { ...a, deleted: true } : a)) });
}

/** Decrypted copy of one attachment, kept in memory for this session. Null if not uploaded yet. */
async function attachmentUrl(att) {
  if (urlCache.has(att.attUid)) return urlCache.get(att.attUid);
  let id = state.blobIds.get(att.attUid);
  if (!id) { await listFiles(); id = state.blobIds.get(att.attUid); }
  if (!id) return null;
  const bytes = await C.decryptBytes(state.key, await downloadBytes(id));
  // The file must be the one this note recorded: stops someone with Drive access swapping one encrypted file for another.
  if (att.sha256 && (await C.sha256Hex(bytes)) !== att.sha256) throw new Error("This file does not match the note it belongs to.");
  const url = URL.createObjectURL(new Blob([bytes], { type: att.mime }));
  urlCache.set(att.attUid, url);
  return url;
}

async function openAttachment(att) {
  try {
    if (!urlCache.has(att.attUid)) setStatus(`Opening ${att.name}…`);
    const url = await attachmentUrl(att);
    if (!url) { setStatus(`${att.name} hasn't finished uploading from the phone yet.`, true); return; }
    setStatus("");
    if (att.mime.startsWith("image/")) {
      const box = document.createElement("div");
      box.className = "lightbox";
      const img = document.createElement("img");
      img.src = url; img.alt = att.name;
      box.append(img);
      box.onclick = () => box.remove();
      document.addEventListener("keydown", function esc(e) { if (e.key === "Escape") { box.remove(); document.removeEventListener("keydown", esc); } });
      document.body.append(box);
    } else {
      const a = document.createElement("a");
      a.href = url; a.download = att.name;
      document.body.append(a); a.click(); a.remove();
    }
  } catch (e) { setStatus("Couldn't open " + att.name + ": " + e.message, true); }
}

/** Chips for a list of attachments. Photos get a thumbnail once opened or uploaded here. */
function renderAtts(container, atts, onRemove) {
  container.replaceChildren(...atts.map((att) => {
    const chip = document.createElement("span");
    chip.setAttribute("role", "button"); chip.tabIndex = 0;
    chip.className = "att" + (att.busy ? " busy" : "");
    chip.title = att.busy ? "Uploading…" : `${att.name} · ${fmtSize(att.size)}`;
    const cached = urlCache.get(att.attUid);
    if (att.mime?.startsWith("image/") && cached) {
      chip.classList.add("photo");
      const img = document.createElement("img"); img.src = cached; img.alt = att.name;
      chip.append(img);
    } else {
      if (att.mime?.startsWith("image/") && !att.busy) loadThumb(att);
      const label = document.createElement("span");
      label.textContent = (att.mime?.startsWith("image/") ? "🖼 " : "📎 ") + (att.busy ? "Uploading " : "") + att.name;
      chip.append(label);
    }
    chip.onclick = () => !att.busy && openAttachment(att).then(() => render());
    if (!att.busy) {
      const x = document.createElement("button");
      x.className = "x"; x.textContent = "✕"; x.title = "Remove";
      x.onclick = (e) => { e.stopPropagation(); if (confirm(`Remove ${att.name}?`)) onRemove(att); };
      chip.append(x);
    }
    return chip;
  }));
}

const thumbLoading = new Set();
/** Fetch + decrypt a photo in the background, then redraw so its thumbnail shows. */
function loadThumb(att) {
  if (thumbLoading.has(att.attUid) || att.size > 4 * 1048576) return;
  thumbLoading.add(att.attUid);
  attachmentUrl(att).then((url) => { if (url) render(); }).catch(() => {}).finally(() => {
    // Not uploaded yet: allow another try on a later redraw (after the next sync).
    setTimeout(() => thumbLoading.delete(att.attUid), 30000);
  });
}

const fmtSize = (b) => (b == null ? "" : b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);

function makeDropZone(el, onFiles) {
  let depth = 0;
  el.addEventListener("dragenter", (e) => { if (e.dataTransfer?.types?.includes("Files")) { depth++; el.classList.add("dropping"); e.preventDefault(); } });
  el.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
  el.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; el.classList.remove("dropping"); } });
  el.addEventListener("drop", (e) => {
    depth = 0; el.classList.remove("dropping");
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) { e.preventDefault(); e.stopPropagation(); onFiles(files); }
  });
}

// ---------- Wiring ----------
async function enterApp() {
  show("viewApp"); renderCapture(); render();
  $("noteText").focus();
  await sync();
  extSay("ready"); // after the first sync, so tasks from Gmail are added to the full list
}

async function afterSignIn() {
  setStatus("Checking your Drive…");
  await loadVaultInfo();
  setStatus("");
  // Unlocked within the last 24 hours on this browser: check the stored key against the vault and skip the passphrase.
  if (state.vault && state.remembered) {
    let ok = false;
    try { ok = (await C.decrypt(state.remembered.key, state.vault.json.check)) === C.CHECK_TEXT; } catch { ok = false; }
    if (ok) { state.key = state.remembered.key; state.remembering = true; await enterApp(); return; }
    await forgetUnlock(); // passphrase was changed on another device
  }
  state.remembered = null;
  const create = !state.vault;
  $("unlockTitle").textContent = create ? "Create your passphrase" : "Enter your passphrase";
  $("unlockHint").textContent = create
    ? "No GetSheetDone vault found yet. Create a passphrase (at least 8 characters). You'll use the same one on your phone. If you forget it, synced notes can't be recovered."
    : "The passphrase you created in GetSheetDone.";
  $("confirmWrap").hidden = !create;
  $("pass2").required = create;
  $("unlockBtn").textContent = create ? "Create vault" : "Unlock";
  show("viewUnlock");
  $("pass").focus();
}

async function main() {
  show("viewSignin");
  await initGoogle();

  $("signinBtn").onclick = async () => {
    $("signinError").textContent = "";
    try { await getToken(); await afterSignIn(); }
    catch (e) { $("signinError").textContent = e.message; }
  };

  // Unlocked in the last 24 hours: try to get back in with no screens at all. If Google needs a click, the sign-in button is still there.
  state.remembered = await loadRemembered();
  if (state.remembered) {
    $("signinBtn").textContent = "Continue with Google";
    try { await getToken(true); await afterSignIn(); } catch { /* the button is shown */ }
  }

  $("unlockForm").onsubmit = async (e) => {
    e.preventDefault();
    $("unlockError").textContent = "";
    const pass = $("pass").value;
    if (!$("confirmWrap").hidden && pass !== $("pass2").value) { $("unlockError").textContent = "The two passphrases don't match."; return; }
    $("unlockBtn").disabled = true; $("unlockBtn").textContent = "Unlocking…";
    try {
      await unlock(pass);
      $("pass").value = ""; $("pass2").value = "";
      if ($("remember").checked) await rememberUnlock(state.key); else await forgetUnlock();
      await enterApp();
    } catch (err) {
      $("unlockError").textContent = err.message;
    } finally {
      $("unlockBtn").disabled = false; $("unlockBtn").textContent = state.vault ? "Unlock" : "Create vault";
    }
  };

  $("noteText").addEventListener("input", renderCapture);
  $("noteText").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); saveNote(); }
  });
  $("saveBtn").onclick = saveNote;
  $("attachBtn").onclick = () => $("fileInput").click();
  $("fileInput").onchange = () => { addPending([...$("fileInput").files]); $("fileInput").value = ""; };
  makeDropZone(document.querySelector(".capture"), addPending);
  // A file dropped outside a note or the capture box must not make the browser open it.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
  $("noteText").addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addPending(files); }
  });
  $("pickInput").onchange = () => {
    if ($("pickInput").value) { state.pendingAt = new Date($("pickInput").value).getTime(); renderCapture(); }
  };
  $("search").addEventListener("input", render);
  $("lockBtn").onclick = async () => { await forgetUnlock(); location.reload(); }; // Lock also removes the 24 hour key
  // Auto-lock: after 15 minutes without a click or a key press the page reloads, which drops the key and the notes from memory.
  // Not while "stay unlocked 24 hours" is on: a reload would just open straight back in, so it would only look like a lock.
  let lastInput = Date.now();
  for (const ev of ["pointerdown", "keydown", "wheel"]) window.addEventListener(ev, () => { lastInput = Date.now(); }, { passive: true, capture: true });
  setInterval(() => { if (state.key && !state.remembering && Date.now() - lastInput > 15 * 60000) location.reload(); }, 20000);
  $("tagDialogClose").onclick = () => $("tagDialog").close();
  $("folderDialogClose").onclick = () => $("folderDialog").close();
  $("folderAddForm").onsubmit = (e) => {
    e.preventDefault();
    if (findOrCreateFolder($("folderAddInput").value)) changed();
    $("folderAddInput").value = "";
  };
  $("tagAddForm").onsubmit = (e) => {
    e.preventDefault();
    if (findOrCreateTag($("tagAddInput").value)) changed();
    $("tagAddInput").value = "";
  };
  $("syncBtn").onclick = syncNow;
  wireSheet();
  $("status").onclick = syncNow; // the status text works as a second Sync button

  // Check for phone changes every 15s while the tab is visible, every 2 min in the background.
  let lastCheck = 0;
  setInterval(() => {
    if (!state.key) return;
    const every = document.hidden ? 120000 : 15000;
    if (Date.now() - lastCheck >= every) { lastCheck = Date.now(); sync(); }
  }, 5000);
  window.addEventListener("focus", () => { if (state.key) { lastCheck = Date.now(); sync(); } });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.key) sync(); });
  setInterval(() => { if (state.key) render(); }, 30000); // keep "overdue" and times fresh
}

main();
