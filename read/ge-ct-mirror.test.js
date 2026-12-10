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
  const runAsync = () => spawn(script, args, { detached: true, stdio: "ignore" });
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

test("a run cut off mid-transfer keeps the previous complete file; the next run completes it", async () => {
  const b = box();
  b.put("var/log/messages.1", "old-complete\n", OLD);
  b.run();
  assert.equal(b.read("messages.1"), "old-complete\n");

  // A large changed file, and kill the pull while it is being written.
  const big = nodePath.join(b.remote, "var/log/messages.1");
  const fd = fs.openSync(big, "w");
  const chunk = Buffer.alloc(1 << 20, 0x61);
  for (let i = 0; i < 300; i++) fs.writeSync(fd, chunk);
  fs.closeSync(fd);
  const child = b.runAsync();
  const tmp = b.loc(".in.messages.1");
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(tmp) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.ok(fs.existsSync(tmp), "transfer goes to a temp name first");
  process.kill(-child.pid, "SIGKILL"); // the whole group, as `timeout` does
  await new Promise((r) => child.on("exit", r));

  assert.equal(b.read("messages.1"), "old-complete\n", "real name never truncated");
  assert.equal(b.ls().filter((f) => /~\d+~$/.test(f)).length, 0, "no ~timestamp~ backups");

  ok(b.run());
  assert.equal(fs.statSync(b.loc("messages.1")).size, 300 << 20);
  assert.ok(!fs.existsSync(tmp), "temp file renamed into place");
});
