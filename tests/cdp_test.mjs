// End-to-end test for the habit tracker in a real headless Chromium over CDP.
// Proves: add, tap-today, revert-tap, streaks (current & best), week-strip backfill,
// persistence across reload, delete + undo, and that habit names are never injected as HTML.
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const WORKSPACE = path.resolve(process.argv[2] || ".");
const PORT = 8123;
const CDP_PORT = 9333;
const SCRATCH = process.env.TMPDIR || "/tmp";
const PROFILE = path.join(SCRATCH, "habit-cdp-profile-" + Date.now());
const CHROME = path.join(process.env.HOME, ".cache/ms-playwright/chromium-1260/chrome-linux64/chrome");
const SHOTS = path.join(WORKSPACE, "tests", "shots");
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  :: " + JSON.stringify(detail) : ""));
}

// ---- tiny static server ----
const server = http.createServer((req, res) => {
  const p = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  const file = path.join(WORKSPACE, path.normalize(p).replace(/^([/\\])+/, ""));
  if (!file.startsWith(WORKSPACE) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end("not found"); return;
  }
  const type = file.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream";
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

// ---- chromium ----
const chrome = spawn(CHROME, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--no-sandbox", "--hide-scrollbars", "--window-size=430,900",
  "--remote-debugging-port=" + CDP_PORT, "--user-data-dir=" + PROFILE, "about:blank",
], { stdio: "ignore" });

async function waitJson(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("CDP endpoint never came up: " + url);
}

const pages = await waitJson("http://127.0.0.1:" + CDP_PORT + "/json/list");
const page = pages.find((p) => p.type === "page");
if (!page) throw new Error("no page target");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let nextId = 1;
const pending = new Map();
const waiters = new Map();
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
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
function once(method, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting " + method)), timeoutMs);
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
  await new Promise((r) => setTimeout(r, 120));
}
async function reload() {
  const loaded = once("Page.loadEventFired");
  await send("Page.reload", {});
  await loaded;
  await new Promise((r) => setTimeout(r, 120));
}
async function shot(name) {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  const f = path.join(SHOTS, name + ".png");
  fs.writeFileSync(f, Buffer.from(data, "base64"));
  return f;
}

await send("Page.enable");
await send("Runtime.enable");
await navigate(`http://127.0.0.1:${PORT}/`);

const APP_URL = `http://127.0.0.1:${PORT}/`;
const KEY = "bigz-habit-tracker-v1";

// 1. empty state
let r = await evaluate(`(() => ({
  empty: !!document.querySelector('.empty'),
  done: document.getElementById('doneCount').textContent,
  title: document.title,
  stored: localStorage.getItem(${JSON.stringify(KEY)}),
}))()`);
check("empty state renders with 0/0", r.empty === true && r.done === "0/0" && r.stored === null, r);

// 2. add a habit through the real form
r = await evaluate(`(() => {
  const input = document.getElementById('habitInput');
  input.value = 'Read 20 pages';
  document.getElementById('addForm').requestSubmit();
  const li = document.querySelector('li.habit');
  return {
    count: document.querySelectorAll('li.habit').length,
    name: li && li.querySelector('.name .t').textContent,
    streakText: li && li.querySelector('.name .s').textContent,
    stored: JSON.parse(localStorage.getItem(${JSON.stringify(KEY)}))
  };
})()`);
check("add habit via form persists to localStorage", r.count === 1 && r.name === "Read 20 pages" && r.stored.habits.length === 1 && r.stored.habits[0].days && Object.keys(r.stored.habits[0].days).length === 0, r);

// 3. tick today
r = await evaluate(`(() => {
  document.querySelector('li.habit .tick').click();
  const li = document.querySelector('li.habit');
  const saved = JSON.parse(localStorage.getItem(${JSON.stringify(KEY)}));
  return {
    pressed: li.querySelector('.tick').getAttribute('aria-pressed'),
    streak: li.querySelector('.name .s').textContent,
    done: document.getElementById('doneCount').textContent,
    days: saved.habits[0].days,
    stripOn: [...li.querySelectorAll('.week .day')].map(d => d.getAttribute('aria-pressed')).join('')
  };
})()`);
const todayKey = await evaluate(`(() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); })()`);
check("tick today updates streak, counter and storage", r.pressed === "true" && r.streak.includes("1-day streak") && r.done === "1/1" && r.days[todayKey] === true && r.stripOn === "falsefalsefalsefalsefalsefalsetrue", r);

// 4. reload -> still there
await reload();
r = await evaluate(`(() => {
  const li = document.querySelector('li.habit');
  return {
    count: document.querySelectorAll('li.habit').length,
    name: li && li.querySelector('.name .t').textContent,
    pressed: li && li.querySelector('.tick').getAttribute('aria-pressed'),
    streak: li && li.querySelector('.name .s').textContent,
    done: document.getElementById('doneCount').textContent
  };
})()`);
check("reload keeps habit, tick and streak", r.count === 1 && r.name === "Read 20 pages" && r.pressed === "true" && r.streak.includes("1-day streak") && r.done === "1/1", r);

// 5. untick today -> streak 0, tick stays persisted
r = await evaluate(`(() => {
  document.querySelector('li.habit .tick').click();
  const li = document.querySelector('li.habit');
  return { pressed: li.querySelector('.tick').getAttribute('aria-pressed'), streak: li.querySelector('.name .s').textContent, done: document.getElementById('doneCount').textContent, stored: JSON.parse(localStorage.getItem(${JSON.stringify(KEY)})) };
})()`);
check("untick clears today and streak drops to 0", r.pressed === "false" && r.streak.includes("0-day streak") && r.done === "0/1" && Object.keys(r.stored.habits[0].days).length === 0, r);

// 6. seed days for streak maths: today, -1, -2 ticked; -4 ticked (gap); -5,-6 ticked
r = await evaluate(`(() => {
  function fmt(d){ return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); }
  function add(d,n){ const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate()+n); return x; }
  const t = new Date();
  const days = {};
  [0,-1,-2,-4,-5,-6].forEach(o => { days[fmt(add(t,o))] = true; });
  const state = { habits: [{ id: 'h1', name: 'Stretch', color: '#4ade80', createdAt: fmt(add(t,-6)), days }] };
  localStorage.setItem(${JSON.stringify(KEY)}, JSON.stringify(state));
  return Object.keys(days).length;
})()`);
await reload();
r = await evaluate(`(() => {
  const li = document.querySelector('li.habit');
  return {
    streak: li.querySelector('.name .s').textContent,
    pressed: li.querySelector('.tick').getAttribute('aria-pressed'),
    done: document.getElementById('doneCount').textContent,
    strip: [...li.querySelectorAll('.week .day')].map(d => d.getAttribute('aria-pressed')).join('')
  };
})()`);
// days: -6,-5,-4 on, -3 off, -2,-1,0 on -> current 3, best 3, total 6; strip oldest->newest: 1 1 1 0 1 1 1
check("seeded streak maths: current 3, best 3, 6 total, strip 1110111", r.streak.includes("3-day streak") && r.streak.includes("best 3") && r.streak.includes("6 total") && r.pressed === "true" && r.done === "1/1" && r.strip === "truetruetruefalsetruetruetrue", r);

// 7. seeded gap: ticked -2,-3 only -> current 0, best 2
r = await evaluate(`(() => {
  function fmt(d){ return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); }
  function add(d,n){ const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate()+n); return x; }
  const t = new Date();
  const days = {}; [-2,-3].forEach(o => { days[fmt(add(t,o))] = true; });
  localStorage.setItem(${JSON.stringify(KEY)}, JSON.stringify({ habits: [{ id: 'h1', name: 'Stretch', color: '#4ade80', createdAt: fmt(add(t,-3)), days }] }));
  return true;
})()`);
await reload();
r = await evaluate(`document.querySelector('li.habit .name .s').textContent`);
check("broken streak: current 0, best 2", r.includes("0-day streak") && r.includes("best 2") && r.includes("2 total"), r);

// 8. ticked yesterday only -> streak still alive (1) before today is ticked
r = await evaluate(`(() => {
  function fmt(d){ return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); }
  function add(d,n){ const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate()+n); return x; }
  const t = new Date();
  const days = {}; days[fmt(add(t,-1))] = true;
  localStorage.setItem(${JSON.stringify(KEY)}, JSON.stringify({ habits: [{ id: 'h1', name: 'Stretch', color: '#4ade80', createdAt: fmt(add(t,-1)), days }] }));
  return true;
})()`);
await reload();
r = await evaluate(`(() => {
  const li = document.querySelector('li.habit');
  return { streak: li.querySelector('.name .s').textContent, pressed: li.querySelector('.tick').getAttribute('aria-pressed'), done: document.getElementById('doneCount').textContent };
})()`);
check("yesterday-only: streak alive at 1, today unticked, 0/1 done", r.streak.includes("1-day streak") && r.pressed === "false" && r.done === "0/1", r);

// 9. week-strip backfill: click the day two before today -> that day becomes ticked and persists
r = await evaluate(`(() => {
  const cells = [...document.querySelectorAll('li.habit .week .day')];
  const target = cells[4]; // offsets 6,5,4,3,2,1,0 -> index 4 = today-2
  const before = target.getAttribute('aria-pressed');
  target.click();
  const cells2 = [...document.querySelectorAll('li.habit .week .day')];
  const stored = JSON.parse(localStorage.getItem(${JSON.stringify(KEY)}));
  return { before, after: cells2[4].getAttribute('aria-pressed'), dayKeys: Object.keys(stored.habits[0].days).length, label: cells2[4].getAttribute('aria-label') };
})()`);
check("week-strip backfill toggles a past day and saves it", r.before === "false" && r.after === "true" && r.dayKeys === 2, r);

// 10. XSS: habit name containing markup stays text
r = await evaluate(`(() => {
  localStorage.removeItem(${JSON.stringify(KEY)});
  return true;
})()`);
await reload();
r = await evaluate(`(() => {
  const input = document.getElementById('habitInput');
  input.value = '<img src=x onerror="window.__pwned=1">';
  document.getElementById('addForm').requestSubmit();
  const li = document.querySelector('li.habit');
  return {
    imgs: document.querySelectorAll('li.habit img').length,
    text: li.querySelector('.name .t').textContent,
    pwned: window.__pwned === undefined ? null : window.__pwned,
    count: document.querySelectorAll('li.habit').length
  };
})()`);
check("habit name is rendered as text, not HTML", r.imgs === 0 && r.pwned === null && r.text.startsWith("<img src=x") && r.count === 1, r);

// 11. delete + undo
r = await evaluate(`(() => {
  window.confirm = () => true;
  document.querySelector('li.habit .del').click();
  const afterDelete = { count: document.querySelectorAll('li.habit').length, empty: !!document.querySelector('.empty'), toast: document.getElementById('toast').textContent, stored: JSON.parse(localStorage.getItem(${JSON.stringify(KEY)})).habits.length };
  [...document.querySelectorAll('#toast button')].find(b => b.textContent === 'Undo').click();
  const afterUndo = { count: document.querySelectorAll('li.habit').length, empty: !!document.querySelector('.empty'), stored: JSON.parse(localStorage.getItem(${JSON.stringify(KEY)})).habits.length, text: document.querySelector('li.habit .name .t').textContent };
  return { afterDelete, afterUndo };
})()`);
check("delete removes habit and Undo restores it", r.afterDelete.count === 0 && r.afterDelete.empty && r.afterDelete.stored === 0 && r.afterDelete.toast.includes("Deleted") && r.afterUndo.count === 1 && !r.afterUndo.empty && r.afterUndo.stored === 1 && r.afterUndo.text.startsWith("<img src=x"), r);

// 12. duplicate name guard
r = await evaluate(`(() => {
  const input = document.getElementById('habitInput');
  input.value = '  READ 20 pages ';
  document.getElementById('addForm').requestSubmit(); // new distinct name from xss one -> adds
  const afterFirst = document.querySelectorAll('li.habit').length;
  input.value = 'read 20 pages';
  document.getElementById('addForm').requestSubmit();
  const afterDup = document.querySelectorAll('li.habit').length;
  return { afterFirst, afterDup, inputKeeps: input.value.trim() === 'read 20 pages' };
})()`);
check("add normalises and blocks case-insensitive duplicates", r.afterFirst === 2 && r.afterDup === 2 && r.inputKeeps === true, r);

// 13. realistic multi-habit demo state for the screenshot
await evaluate(`(() => {
  function fmt(d){ return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); }
  function add(d,n){ const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate()+n); return x; }
  const t = new Date();
  function days(offs) { const o = {}; offs.forEach(n => o[fmt(add(t,n))] = true); return o; }
  const state = { habits: [
    { id: 'a', name: 'Read 20 pages', color: '#7dd3fc', createdAt: fmt(add(t,-20)), days: days([0,-1,-2,-3,-4,-5,-6,-8,-9,-10,-11,-12]) },
    { id: 'b', name: 'Walk 30 minutes', color: '#4ade80', createdAt: fmt(add(t,-9)), days: days([-1,-2,-3,-5]) },
    { id: 'c', name: 'Drink 2L water', color: '#fbbf24', createdAt: fmt(add(t,-3)), days: days([0,-1,-2]) },
  ]};
  localStorage.setItem(${JSON.stringify(KEY)}, JSON.stringify(state));
  return true;
})()`);
await reload();
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
await new Promise((r) => setTimeout(r, 150));
const darkShot = await shot("tracker-mobile-dark");
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
await new Promise((r) => setTimeout(r, 150));
const mobileShot = await shot("tracker-mobile");
await send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
await new Promise((r) => setTimeout(r, 200));
const desktopShot = await shot("tracker-desktop");
check("screenshots captured", fs.existsSync(mobileShot) && fs.existsSync(desktopShot) && fs.existsSync(darkShot), { mobileShot, desktopShot, darkShot });

r = await evaluate(`(() => {
  const rows = [...document.querySelectorAll('li.habit')].map(li => ({ name: li.querySelector('.name .t').textContent, sub: li.querySelector('.name .s').textContent, pressed: li.querySelector('.tick').getAttribute('aria-pressed') }));
  return { rows, done: document.getElementById('doneCount').textContent, title: document.title };
})()`);
check("demo state: 2/3 done today, streaks 7, 3 (alive via yesterday), 3", r.done === "2/3" && r.rows.length === 3 && r.rows[0].sub.includes("7-day streak") && r.rows[0].sub.includes("best 7") && r.rows[0].sub.includes("12 total") && r.rows[1].sub.includes("3-day streak") && r.rows[1].sub.includes("best 3") && r.rows[2].sub.includes("3-day streak") && r.rows[2].pressed === "true" && r.rows[1].pressed === "false", r);

// summary
const failed = results.filter((x) => !x.ok);
console.log(`\n=== ${results.length - failed.length}/${results.length} passed ===`);
ws.close();
chrome.kill("SIGKILL");
server.close();
fs.rmSync(PROFILE, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
