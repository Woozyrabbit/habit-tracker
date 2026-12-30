// Regression test for the Chrome leak: verify_live.mjs must kill its headless Chromium
// and remove its profile even when it throws mid-run (previously the cleanup lines only
// ran at the very end of the script, so any thrown evaluate left Chrome on port 9334).
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "verify_live.mjs");
const CDP = "http://127.0.0.1:9334/json/list";

function runVerify(url, tmpdir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, url, tmpdir], {
      env: { ...process.env, TMPDIR: tmpdir }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 60000);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function portClosed() {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(CDP); await r.text(); } catch { return true; }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function main() {
  // A page that loads but is not the tracker: the first evaluated call returns a FAIL
  // check, the second throws (no #habitInput), so verify_live exits from mid-run.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>Wrong page</title><body><div class='empty'>nope</div></body>");
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const port = server.address().port;
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-live-test-"));
  const results = [];
  const check = (name, ok, detail) => {
    results.push(ok);
    console.log((ok ? "PASS " : "FAIL ") + name + (detail ? " :: " + JSON.stringify(detail) : ""));
  };

  const { code, stdout, stderr } = await runVerify(`http://127.0.0.1:${port}/`, tmpdir);
  server.close();

  check("mid-run failure exits non-zero", code === 1, { code });
  check("failure reported on stderr", /failed mid-run/.test(stderr), { stderr: stderr.slice(0, 200) });
  check("no Chrome left listening on 9334", await portClosed(), {});
  const leftovers = fs.readdirSync(tmpdir).filter((f) => f.startsWith("habit-live-profile-"));
  check("profile directory removed", leftovers.length === 0, { leftovers });

  fs.rmSync(tmpdir, { recursive: true, force: true });
  const ok = results.every(Boolean);
  console.log(`=== verify_live cleanup: ${ok ? "PASS" : "FAIL"} ===`);
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
