// GetSheetDone for Gmail: background worker.
// Gets a task from the Gmail button, keeps it in a small queue (one storage key per task, "q:<id>") and makes sure the
// GetSheetDone web page is open. The web page takes the task when it is unlocked and then removes it from the queue.
const WEB = "https://guykolb1.github.io/nudge-web/";
const PREFIX = "q:";
const DAY = 86400000;
const ID = /^[0-9a-f-]{36}$/;

async function webTab() {
  const tabs = await chrome.tabs.query({ url: WEB + "*" });
  return tabs[0] || null;
}

let opening = null;
/** Makes sure the web page exists (in the background, so Gmail stays in front). */
function ensureWeb() {
  opening = opening || (async () => {
    try { if (!(await webTab())) await chrome.tabs.create({ url: WEB, active: false }); }
    finally { opening = null; }
  })();
  return opening;
}

async function showWeb() {
  const tab = await webTab();
  if (!tab) { await chrome.tabs.create({ url: WEB, active: true }); return; }
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

async function pruneOld() {
  const all = await chrome.storage.local.get(null);
  const stale = Object.entries(all).filter(([k, v]) => k.startsWith(PREFIX) && (!v || Date.now() - v.at > DAY)).map(([k]) => k);
  if (stale.length) await chrome.storage.local.remove(stale);
}

async function add(task) {
  if (!task || typeof task.id !== "string" || !ID.test(task.id) || typeof task.text !== "string" || !task.text.trim()) throw new Error("bad task");
  await pruneOld();
  await chrome.storage.local.set({ [PREFIX + task.id]: { id: task.id, text: task.text.trim().slice(0, 4000), at: Date.now() } });
  await ensureWeb();
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // Only the Gmail content script may ask for anything.
  if (!sender.tab || !sender.url || !sender.url.startsWith("https://mail.google.com/")) return false;
  if (msg?.type === "add") add(msg.task).then(() => reply({ ok: true }), (e) => reply({ ok: false, error: String(e.message || e) }));
  else if (msg?.type === "open") showWeb().then(() => reply({ ok: true }), (e) => reply({ ok: false, error: String(e.message || e) }));
  else return false;
  return true; // the answer comes later
});
