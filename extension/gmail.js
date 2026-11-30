// GetSheetDone for Gmail: runs inside Gmail.
// Shows an "Add to GetSheetDone" button while an email is open. The task is the subject, the sender, any text you selected
// and a link back to the email. Not the email body. It goes to the GetSheetDone web page through the background worker.
(() => {
  "use strict";
  if (window.__gsdGmail) return;
  window.__gsdGmail = true;

  const PREFIX = "q:";
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  const visible = (e) => e && e.offsetParent !== null;

  const btn = el("button", "gsd-btn", "+ GetSheetDone");
  btn.type = "button";
  btn.title = "Make this email a GetSheetDone task";
  const toastBox = el("div", "gsd-toast");
  document.documentElement.append(btn, toastBox);

  // ---------- Reading the open email ----------
  function readSubject() {
    const h = [...document.querySelectorAll("h2.hP")].find(visible);
    if (h && h.textContent.trim()) return h.textContent.trim();
    // Fallback: the tab title is "Subject - you@gmail.com - Gmail".
    return document.title.replace(/^\(\d+\)\s*/, "").replace(/ - [^ ]*@[^ ]* - Gmail$/, "").trim();
  }
  function readSender() {
    const all = [...document.querySelectorAll("span.gD")].filter(visible);
    const s = all[all.length - 1]; // the newest message in the thread
    return s ? (s.getAttribute("name") || s.textContent || "").trim() : "";
  }
  /** An email is open when the address ends in a long thread id and Gmail shows a subject. */
  function emailOpen() {
    return /\/[A-Za-z0-9_-]{15,}$/.test(location.hash) &&
      (!![...document.querySelectorAll("h2.hP")].find(visible) || !!document.querySelector("[data-message-id]"));
  }
  function buildTask() {
    const lines = [readSubject() || "Email"];
    const sender = readSender();
    if (sender) lines.push("From: " + sender);
    const picked = (getSelection()?.toString() || "").replace(/\s+/g, " ").trim().slice(0, 500);
    if (picked) lines.push('"' + picked + '"');
    lines.push(location.href);
    return lines.join("\n");
  }

  // ---------- Button and messages ----------
  let hideTimer = null;
  function toast(text, withOpen = false, hideAfter = 0) {
    clearTimeout(hideTimer);
    toastBox.replaceChildren(document.createTextNode(text));
    if (withOpen) {
      const open = el("button", "", "Open");
      open.type = "button";
      open.onclick = () => chrome.runtime.sendMessage({ type: "open" }).catch(() => {});
      toastBox.append(open);
    }
    toastBox.classList.add("gsd-show");
    if (hideAfter) hideTimer = setTimeout(() => toastBox.classList.remove("gsd-show"), hideAfter);
  }

  const waiting = new Map(); // task id -> timer that shows "waiting for unlock"
  function watch(id) {
    toast("Adding to GetSheetDone...");
    waiting.set(id, setTimeout(() => toast("Saved. GetSheetDone needs to be unlocked to take it. Open it and unlock.", true), 4000));
  }
  // The web page removes the task from the queue once it is written to Drive: that is the "done" signal.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    for (const [id, timer] of waiting) {
      const c = changes[PREFIX + id];
      if (c && !c.newValue) {
        clearTimeout(timer);
        waiting.delete(id);
        toast("Added to GetSheetDone", false, 2500);
      }
    }
  });

  let addedFor = null; // the address of the email already added
  btn.onclick = async () => {
    const id = crypto.randomUUID();
    btn.disabled = true;
    watch(id);
    try {
      const r = await chrome.runtime.sendMessage({ type: "add", task: { id, text: buildTask() } });
      if (!r?.ok) throw new Error(r?.error || "no answer");
      addedFor = location.hash;
    } catch {
      clearTimeout(waiting.get(id));
      waiting.delete(id);
      toast("Could not add it. Reload this Gmail tab and try again.", false, 5000);
    }
    refresh();
  };

  function refresh() {
    const open = emailOpen();
    btn.classList.toggle("gsd-show", open);
    if (!open) toastBox.classList.remove("gsd-show");
    const done = addedFor !== null && addedFor === location.hash;
    btn.disabled = done;
    btn.textContent = done ? "Added ✓" : "+ GetSheetDone";
  }

  window.addEventListener("hashchange", refresh);
  setInterval(refresh, 1000); // Gmail changes the page without reloading it
  refresh();
})();
