// read/ge-ct-mirror.test.js — read/sh/GE/ge_ct_22_1.sh fetches only what changed.
// Runs the REAL script with exactly two substitutions: `open sftp://...` ->
// `open file:///` (lftp's local protocol: same mirror code, no network, no
// device) and the remote dirs re-rooted under a temp dir. Every lftp setting
// and mirror command is the script's own.
// Run from the repo root:  node --test read/ge-ct-mirror.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync, spawn } = require("child_process");

const SCRIPT = nodePath.join(__dirname, "sh/GE/ge_ct_22_1.sh");
const SCRIPT_TEXT = fs.readFileSync(SCRIPT, "utf8");
const REMOTE_DIRS = ["/usr/g/service/log", "/usr/g/service/state", "/var/log"];

// A box: remote root + local mirror dir + the transformed script.
const box = () => {
  const base = fs.mkdtempSync(nodePath.join(os.tmpdir(), "gect-"));
  const remote = nodePath.join(base, "remote");
  const local = nodePath.join(base, "local");
  let text = SCRIPT_TEXT;
  const open = "open sftp://$2:$3@$1;";
  assert.ok(text.includes(open));
  text = text.replace(open, "open file:///;");
  for (const d of REMOTE_DIRS) {
    fs.mkdirSync(remote + d, { recursive: true });
    const n = text.split(` ${d} $4;`).length - 1;
    assert.equal(n, 1, `${d} mirrored exactly once`);
    text = text.replace(` ${d} $4;`, ` ${remote}${d} $4;`);
  }
  const script = nodePath.join(base, "ge_ct_22_1.sh");
  fs.writeFileSync(script, text, { mode: 0o755 });
  const put = (rel, content, mtime) => {
    const p = nodePath.join(remote, rel);
    fs.writeFileSync(p, content);
    if (mtime) fs.utimesSync(p, mtime, mtime);
    return p;
  };
  const args = ["10.0.0.1", "user", "pw", local];
  const run = () => spawnSync(script, args, { encoding: "utf8" });
  const runAsync = () => spawn(script, args, { stdio: "ignore" });
  const loc = (name) => nodePath.join(local, name);
  const read = (name) => fs.readFileSync(loc(name), "utf8");
  const ino = (name) => fs.statSync(loc(name)).ino;
  const ls = () => fs.readdirSync(local).sort();
  return { remote, local, put, run, runAsync, loc, read, ino, ls };
};
const OLD = new Date("2026-11-01T00:00:00Z");
const ok = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "", "a clean pull writes nothing to stderr");
};

test("script keeps its inner `timeout 240` and drops mget", () => {
  assert.match(SCRIPT_TEXT, /^timeout 240 lftp -c /m);
  const code = SCRIPT_TEXT.replace(/^#.*$/gm, "");
  assert.doesNotMatch(code, /\bmget\b/);
  assert.match(SCRIPT_TEXT, /set xfer:use-temp-file yes;/);
  assert.match(SCRIPT_TEXT, /set xfer:make-backup no;/);
  assert.doesNotMatch(code, /mirror[^;]*(--only-newer|\s-c\s|--continue)/);
});

test("first run: every listed file arrives with the remote mtime; others and absent optional files are skipped quietly", () => {
  const b = box();
  b.put("usr/g/service/log/gesys_CT1.log", "g1\n", OLD);
  b.put("usr/g/service/log/other.log", "no\n");
  b.put("usr/g/service/state/ssw.dastools.hist", "d\n");
  b.put("usr/g/service/state/ssw.dastools.hist.1", "d1\n");
  b.put("usr/g/service/state/TubeSpits.csv", "t\n");
  b.put("usr/g/service/state/unrelated.csv", "no\n");
  // air_bubble_detection_result.csv deliberately absent (optional on the box)
  b.put("var/log/messages", "m0\n");
  b.put("var/log/messages.1", "m1\n", OLD);
  b.put("var/log/secure", "no\n");
  ok(b.run());
  assert.deepEqual(b.ls(), [
    "TubeSpits.csv", "gesys_CT1.log", "messages", "messages.1",
    "ssw.dastools.hist", "ssw.dastools.hist.1",
  ]);
  assert.equal(b.read("gesys_CT1.log"), "g1\n");
  assert.equal(fs.statSync(b.loc("messages.1")).mtime.getTime(), OLD.getTime());
});

test("unchanged files are not transferred again; grown, rotated and truncated ones are", () => {
  const b = box();
  b.put("usr/g/service/log/gesys_CT1.log", "g1\n", OLD);
  b.put("usr/g/service/state/image_analysis.csv", "img\n", OLD);
  b.put("var/log/messages", "m0\n", new Date("2026-12-01T00:00:00Z"));
  b.put("var/log/messages.1", "m1\n", OLD);
  ok(b.run());
  const before = { img: b.ino("image_analysis.csv"), g: b.ino("gesys_CT1.log") };

  // unchanged: same file left in place (a transfer renames a new file in)
  ok(b.run());
  assert.equal(b.ino("image_analysis.csv"), before.img);
  assert.equal(b.ino("gesys_CT1.log"), before.g);

  // grows in place
  fs.appendFileSync(nodePath.join(b.remote, "usr/g/service/log/gesys_CT1.log"), "g2\n");
  // rotation: messages.1 -> .2, messages -> .1, new messages
  const vl = nodePath.join(b.remote, "var/log");
  fs.renameSync(`${vl}/messages.1`, `${vl}/messages.2`);
  fs.renameSync(`${vl}/messages`, `${vl}/messages.1`);
  b.put("var/log/messages", "new\n");
  ok(b.run());
  assert.equal(b.read("gesys_CT1.log"), "g1\ng2\n");
  assert.notEqual(b.ino("gesys_CT1.log"), before.g, "inode witness: a transfer replaces the file");
  assert.equal(b.read("messages"), "new\n");
  assert.equal(b.read("messages.1"), "m0\n");
  assert.equal(b.read("messages.2"), "m1\n");
  assert.equal(b.ino("image_analysis.csv"), before.img);

  // a truncated local copy with a NEWER mtime than the remote is fetched again
  fs.writeFileSync(b.loc("gesys_CT1.log"), "g");
  ok(b.run());
  assert.equal(b.read("gesys_CT1.log"), "g1\ng2\n");
  assert.equal(b.ls().filter((f) => /~\d+~$|^\.in\./.test(f)).length, 0);
});

// Children of `pid`, from /proc (no pgrep needed).
const childrenOf = (pid) =>
  fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).flatMap((d) => {
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, "utf8");
      const [, comm, rest] = stat.match(/^\d+ \((.*)\) (.*)$/s);
      return Number(rest.split(" ")[1]) === pid ? [{ pid: Number(d), comm }] : [];
    } catch {
      return []; // exited while scanning
    }
  });
const waitFor = async (pred, what, ms = 20_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = pred();
    if (v) return v;
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
};

// Cut a pull off mid-transfer. GNU `timeout` (no --foreground) moves itself
// and lftp into their own process group, so signalling the bash script's
// group would orphan them. Signal the process that production's cut-off
// reaches instead, then wait for the script: it exits only after `timeout`
// has reaped lftp, so nothing is still writing when the test looks.
//   via "timeout": SIGTERM to `timeout`, which forwards it to lftp -- what
//                  production's `timeout 240` does.
//   via "lftp":    SIGKILL to lftp itself -- a hard kill, no cleanup at all.
const BIG = 300 << 20;
for (const [via, signal] of [["timeout", "SIGTERM"], ["lftp", "SIGKILL"]]) {
  test(`a run cut off mid-transfer (${signal} to ${via}) keeps the previous complete file; the next run completes it`, async () => {
    const b = box();
    b.put("var/log/messages.1", "old-complete\n", OLD);
    ok(b.run());
    assert.equal(b.read("messages.1"), "old-complete\n");

    const big = nodePath.join(b.remote, "var/log/messages.1");
    const fd = fs.openSync(big, "w");
    const chunk = Buffer.alloc(1 << 20, 0x61);
    for (let i = 0; i < BIG >> 20; i++) fs.writeSync(fd, chunk);
    fs.closeSync(fd);

    const child = b.runAsync();
    const exited = new Promise((r) => child.on("exit", r));
    const tmp = b.loc(".in.messages.1");
    const timeoutProc = await waitFor(
      () => childrenOf(child.pid).find((c) => c.comm === "timeout"), "timeout");
    const lftp = await waitFor(
      () => childrenOf(timeoutProc.pid).find((c) => c.comm === "lftp"), "lftp");
    // Started = bytes landing anywhere (temp name, or the real name if a
    // regression wrote there directly).
    const size = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0);
    const real = b.loc("messages.1");
    await waitFor(() => size(tmp) > 0 || size(real) !== "old-complete\n".length,
      "transfer to start");
    process.kill(via === "timeout" ? timeoutProc.pid : lftp.pid, signal);
    await exited;
    assert.ok(!fs.existsSync(`/proc/${lftp.pid}`), "lftp is gone before the re-run");

    assert.equal(b.read("messages.1"), "old-complete\n", "real name never truncated");
    // Really cut off: a partial temp file.
    const partial = size(tmp);
    assert.ok(partial > 0 && partial < BIG, `cut off mid-transfer (${partial} of ${BIG} bytes)`);
    assert.equal(b.ls().filter((f) => /~\d+~$/.test(f)).length, 0, "no ~timestamp~ backups");

    ok(b.run());
    assert.equal(fs.statSync(b.loc("messages.1")).size, BIG);
    assert.ok(!fs.existsSync(tmp), "temp file renamed into place");
  });
}
