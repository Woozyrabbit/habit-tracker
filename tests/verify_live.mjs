// Verifies the LIVE hosted page end-to-end in a real headless Chromium:
// loads the public URL, adds a habit, ticks it, reloads, and checks it persisted.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const URL_UNDER_TEST = process.argv[2];
if (!URL_UNDER_TEST) { console.error("usage: node verify_live.mjs <url>"); process.exit(2); }
const SHOT_DIR = process.argv[3] || ".";
const CDP_PORT = 9334;
const SCRATCH = process.env.TMPDIR || "/tmp";
const PROFILE = path.join(SCRATCH, "habit-live-profile-" + Date.now());
const CHROME = path.join(process.env.HOME, ".cache/ms-playwright/chromium-1260/chrome-linux64/chrome");

const chrome = spawn(CHROME, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--no-sandbox", "--hide-scrollbars", "--window-size=430,900",
  "--remote-debugging-port=" + CDP_PORT, "--user-data-dir=" + PROFILE, "about:blank",
], { stdio: "ignore" });

let ws = null;
let ok = false;

async function waitJson(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("CDP endpoint never came up");
}

// Everything after the spawn runs inside try/finally: a mid-run failure (bad page,
// thrown evaluate, timeout) must still kill Chrome and remove the profile, or the
// next run finds port 9334 taken and a stale profile left behind.
async function run() {
  const pages = await waitJson("http://127.0.0.1:" + CDP_PORT + "/json/list");
  const page = pages.find((p) => p.type === "page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let nextId = 1; const pending = new Map(); const waiters = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    } else if (msg.method && waiters.has(msg.method)) {
      for (const w of waiters.get(msg.method).splice(0)) w(msg.params);
    }
  };
  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  }
  function once(method, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout " + method)), timeoutMs);
      const arr = waiters.get(method) || [];
      arr.push((p) => { clearTimeout(t); resolve(p); });
      waiters.set(method, arr);
    });
  }
  async function evaluate(expression) {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("page JS error: " + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
    return r.result.value;
  }
  async function navigate(url) {
    const loaded = once("Page.loadEventFired");
    await send("Page.navigate", { url });
    await loaded;
    // Condition wait instead of a fixed sleep: htmlpreview fetches the file from the
    // GitHub API and document.writes it after load, so #habitInput can appear late.
    for (let i = 0; i < 60; i++) {
      const ready = await evaluate(`!!document.querySelector('#habitInput, .empty')`);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  async function reload() {
    const loaded = once("Page.loadEventFired");
    await send("Page.reload", {});
    await loaded;
    await new Promise((r) => setTimeout(r, 200));
  }

  const out = [];
  function check(name, okv, detail) { out.push(okv); console.log((okv ? "PASS " : "FAIL ") + name + " :: " + JSON.stringify(detail)); }

  await send("Page.enable"); await send("Runtime.enable");
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await navigate(URL_UNDER_TEST);

  let r = await evaluate(`(() => ({ url: location.href, title: document.title, empty: !!document.querySelector('.empty'), done: document.getElementById('doneCount') && document.getElementById('doneCount').textContent }))()`);
  check("live page loads and renders", r.url.startsWith("https://") && r.title.startsWith("Daily") && r.empty === true && r.done === "0/0", r);

  r = await evaluate(`(() => {
  const input = document.getElementById('habitInput');
  input.value = 'Test the live link';
  document.getElementById('addForm').requestSubmit();
  document.querySelector('li.habit .tick').click();
  const li = document.querySelector('li.habit');
  return { count: document.querySelectorAll('li.habit').length, pressed: li.querySelector('.tick').getAttribute('aria-pressed'), streak: li.querySelector('.name .s').textContent, done: document.getElementById('doneCount').textContent, stored: !!localStorage.getItem('bigz-habit-tracker-v1') };
})()`);
  check("add + tick on live page", r.count === 1 && r.pressed === "true" && r.streak.includes("1-day streak") && r.done === "1/1" && r.stored === true, r);

  await reload();
  r = await evaluate(`(() => {
  const li = document.querySelector('li.habit');
  return { count: document.querySelectorAll('li.habit').length, name: li && li.querySelector('.name .t').textContent, pressed: li && li.querySelector('.tick').getAttribute('aria-pressed'), done: document.getElementById('doneCount').textContent };
})()`);
  check("reload on live origin keeps the tick (localStorage)", r.count === 1 && r.name === "Test the live link" && r.pressed === "true" && r.done === "1/1", r);

  const { data } = await send("Page.captureScreenshot", { format: "png" });
  const shotPath = path.join(SHOT_DIR, "live-check.png");
  fs.writeFileSync(shotPath, Buffer.from(data, "base64"));
  console.log("screenshot: " + shotPath);

  ok = out.every(Boolean);
  console.log(`=== live verification: ${ok ? "PASS" : "FAIL"} ===`);
}

async function cleanup() {
  if (ws) { try { ws.close(); } catch {} }
  if (chrome.exitCode === null) {
    const exited = new Promise((res) => chrome.once("exit", res));
    try { chrome.kill("SIGKILL"); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
  }
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
}

try {
  await run();
} catch (err) {
  console.error("verify_live: failed mid-run: " + (err && err.stack ? err.stack : err));
} finally {
  await cleanup();
}
process.exit(ok ? 0 : 1);
