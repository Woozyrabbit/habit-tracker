// Quick probe: load a URL in headless Chromium and print title, body text and whether the app booted.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const URL_UNDER_TEST = process.argv[2];
const SHOT = process.argv[3] || null;
const CDP_PORT = 9335;
const SCRATCH = process.env.TMPDIR || "/tmp";
const PROFILE = path.join(SCRATCH, "habit-probe-" + Date.now());
const CHROME = path.join(process.env.HOME, ".cache/ms-playwright/chromium-1260/chrome-linux64/chrome");
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-sandbox", "--hide-scrollbars",
  "--window-size=430,900", "--remote-debugging-port=" + CDP_PORT, "--user-data-dir=" + PROFILE, "about:blank"], { stdio: "ignore" });
async function waitJson(url, tries = 80) { for (let i = 0; i < tries; i++) { try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {} await new Promise((r) => setTimeout(r, 250)); } throw new Error("no cdp"); }
const pages = await waitJson("http://127.0.0.1:" + CDP_PORT + "/json/list");
const page = pages.find((p) => p.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let nextId = 1; const pending = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); } };
const send = (method, params = {}) => { const id = nextId++; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); }); };
const evaluate = async (expr) => { const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? { error: String(r.exceptionDetails.exception && r.exceptionDetails.exception.description || JSON.stringify(r.exceptionDetails)) } : r.result.value; };
await send("Page.enable"); await send("Runtime.enable");
await send("Page.navigate", { url: URL_UNDER_TEST });
await new Promise((r) => setTimeout(r, 4000));
const info = await evaluate(`(() => ({ href: location.href, title: document.title, hasApp: !!document.getElementById('habitInput'), links: [...document.querySelectorAll('a')].slice(0,6).map(a => a.textContent.trim() + ' -> ' + a.getAttribute('href')), text: (document.body ? document.body.innerText : '').slice(0, 600) }))()`);
console.log(JSON.stringify(info, null, 2));
if (SHOT) { const { data } = await send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(SHOT, Buffer.from(data, "base64")); console.log("shot: " + SHOT); }
ws.close(); chrome.kill("SIGKILL"); fs.rmSync(PROFILE, { recursive: true, force: true });
process.exit(0);
