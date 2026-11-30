// GetSheetDone for Gmail: runs on the GetSheetDone web page only.
// The page says "ready" once it is unlocked. Then the bridge hands it the queued tasks. The page says "ack" once a task is
// written to Drive, and only then the task leaves the queue. Nothing is sent anywhere else.
(() => {
  "use strict";
  const PREFIX = "q:";
  const DAY = 86400000;
  const ID = /^[0-9a-f-]{36}$/;
  let ready = false;

  const say = (type, extra = {}) => window.postMessage({ source: "gsd-extension", type, ...extra }, location.origin);

  async function deliver() {
    if (!ready) return;
    const all = await chrome.storage.local.get(null);
    const tasks = [], stale = [];
    for (const [k, v] of Object.entries(all)) {
      if (!k.startsWith(PREFIX)) continue;
      if (!v || Date.now() - v.at > DAY) stale.push(k);
      else tasks.push({ id: v.id, text: v.text });
    }
    if (stale.length) await chrome.storage.local.remove(stale);
    if (tasks.length) say("tasks", { tasks });
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const d = e.data;
    if (!d || d.source !== "gsd-page") return;
    if (d.type === "ready") { ready = true; deliver(); }
    else if (d.type === "ack" && Array.isArray(d.ids)) {
      const keys = d.ids.filter((i) => typeof i === "string" && ID.test(i)).map((i) => PREFIX + i);
      if (keys.length) chrome.storage.local.remove(keys);
    }
  });

  // A task added in Gmail while this page is open and unlocked.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && Object.keys(changes).some((k) => k.startsWith(PREFIX) && changes[k].newValue)) deliver();
  });

  say("hello"); // the page answers "ready" if it is already unlocked
})();
