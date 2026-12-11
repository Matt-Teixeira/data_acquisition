// read/phil-mri-mirror.test.js — the Philips MRI MMB mirror compares file
// contents (rsync -c), so a file whose content is unchanged is never rewritten,
// even when the MMB box re-stamps its mtime every cycle.
//   * read/sh/rsync_mmb.sh (remote mirror, rsync -rcz --delete): runs the REAL
//     script; `ssh` on PATH is a fake that runs the remote side locally (no
//     network, no device).
//   * read/sh/rsync_{pattern,monitoring,logcurrent}_local.sh (local copies out
//     of the mirror, rsync -c / -rc): run the REAL scripts.
// No -t anywhere, on purpose: with -c, -t updates an unchanged file's time in
// place, which fails EPERM (code 23) on a file owned by another uid (svc vs a
// dev-clone run share these dirs). Verified in the image with gosu; a non-root
// test cannot chown, so that part is pinned by the "re-stamped" tests (an
// unchanged file's local mtime must stay put) and the static flag checks.
// Run from the repo root:  node --test read/phil-mri-mirror.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync } = require("child_process");
const { extractConnectionError, connection_regexes } = require("../util/tools/connection_regex");

const SH = nodePath.join(__dirname, "sh");
const tmp = (p) => fs.mkdtempSync(nodePath.join(os.tmpdir(), p));
const classify = (text) => extractConnectionError(text, connection_regexes);
const OLD = new Date("2026-11-01T00:00:00Z");
const NEWER = new Date("2026-12-11T09:40:31Z");
const LATER = new Date("2026-12-11T20:15:00Z");
const sec = (p) => Math.floor(fs.statSync(p).mtimeMs / 1000);
const ino = (p) => fs.statSync(p).ino;
const stamp = (p) => [ino(p), sec(p)];
const put = (p, text, mtime = NEWER) => {
  fs.mkdirSync(nodePath.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  fs.utimesSync(p, mtime, mtime);
  return p;
};
const touch = (p, mtime) => fs.utimesSync(p, mtime, mtime);
const rsyncFlags = (text) =>
  (text.replace(/^\s*#.*$/gm, "").match(/^\s*rsync\b[^\n]*/gm) || []).map((l) =>
    l.split(/\s+/).filter((t) => /^-[a-zA-Z]+$/.test(t)).join("")
  );

// ---------------------------------------------------------------------------
// rsync_mmb.sh (remote mirror)
// ---------------------------------------------------------------------------
const MIRROR_TEXT = fs.readFileSync(nodePath.join(SH, "rsync_mmb.sh"), "utf8");
const KEY_SRC = '"/opt/resources/ssh/${SSH_KEY}"';
const REMOTE_DIR = "/home/avante/host_logfiles";

// Fake ssh: drop options + host, run the remote command locally.
const FAKE_SSH = `#!/bin/bash
while [ $# -gt 0 ]; do
  case "$1" in -o|-l|-p|-F|-i) shift 2 ;; -*) shift ;; *) break ;; esac
done
shift   # host
sh -c "$*"
`;

// A box running `text` (a version of rsync_mmb.sh) against a local "remote".
const mirrorBox = (text = MIRROR_TEXT) => {
  const base = tmp("philmir-");
  const remote = nodePath.join(base, "remote/host_logfiles");
  const dest = nodePath.join(base, "files/SME00000");
  const bin = nodePath.join(base, "bin");
  for (const d of [remote, dest, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(nodePath.join(bin, "ssh"), FAKE_SSH, { mode: 0o755 });
  fs.writeFileSync(nodePath.join(base, "key"), "not a key\n");
  assert.equal(text.split(KEY_SRC).length - 1, 1, "one key source");
  const cmdLines = text.split("\n").filter((l) => !/^\s*#/.test(l) && l.includes(`:${REMOTE_DIR} `));
  assert.equal(cmdLines.length, 1, "one remote dir in the command");
  const script = nodePath.join(base, "rsync_mmb.sh");
  fs.writeFileSync(
    script,
    text
      .replace(KEY_SRC, `"${base}/key"`)
      .split("\n")
      .map((l) => (/^\s*#/.test(l) ? l : l.split(`:${REMOTE_DIR} `).join(`:${remote} `)))
      .join("\n"),
    { mode: 0o755 }
  );
  const run = () =>
    spawnSync(script, ["avante", "10.0.0.1", dest], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SSH_KEY: "unused" },
    });
  const rem = (n) => nodePath.join(remote, n);
  const loc = (n) => nodePath.join(dest, "host_logfiles", n);
  return { base, remote, dest, run, rem, loc };
};

const NAMES = ["rmmu20261101000000.log", "monitoring_magnet.dat", "logcurrent.log"];
const seed = (b) => {
  put(b.rem(NAMES[0]), "old report\n", OLD);
  put(b.rem(NAMES[1]), "2026-12-11 09:00:00 1.0\n");
  put(b.rem(NAMES[2]), "line 1\n");
  touch(b.remote, NEWER);
};
// After the first pass, push local mtimes into the past so a rewrite is visible.
const firstPass = (b) => {
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  for (const n of NAMES) touch(b.loc(n), OLD);
};

test("rsync_mmb.sh: first run mirrors every file", () => {
  const b = mirrorBox();
  seed(b);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  for (const n of NAMES) assert.equal(fs.readFileSync(b.loc(n), "utf8"), fs.readFileSync(b.rem(n), "utf8"), n);
});

test("rsync_mmb.sh: unchanged files are not touched", () => {
  const b = mirrorBox();
  seed(b);
  firstPass(b);
  const before = NAMES.map((n) => stamp(b.loc(n)));
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(NAMES.map((n) => stamp(b.loc(n))), before);
});

// The case -c exists for: the MMB box re-stamps files whose content is unchanged.
test("rsync_mmb.sh: a re-stamped file with unchanged content is not touched", () => {
  const b = mirrorBox();
  seed(b);
  firstPass(b);
  const before = NAMES.map((n) => stamp(b.loc(n)));
  for (const n of NAMES) touch(b.rem(n), LATER);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(NAMES.map((n) => stamp(b.loc(n))), before, "rewritten, or its time set (-t)");
});

test("rsync_mmb.sh: a grown file is updated", () => {
  const b = mirrorBox();
  seed(b);
  firstPass(b);
  put(b.rem("logcurrent.log"), "line 1\nline 2\n", LATER);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(b.loc("logcurrent.log"), "utf8"), "line 1\nline 2\n");
});

// Same size and same mtime: the quick check alone would skip it; -c does not.
test("rsync_mmb.sh: changed content with the same size and mtime is still updated", () => {
  const b = mirrorBox();
  seed(b);
  assert.equal(b.run().status, 0);
  touch(b.loc("monitoring_magnet.dat"), NEWER);
  put(b.rem("monitoring_magnet.dat"), "2026-12-11 09:00:00 2.0\n", NEWER);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(b.loc("monitoring_magnet.dat"), "utf8"), "2026-12-11 09:00:00 2.0\n");
});

test("rsync_mmb.sh: a file deleted on the device is removed locally (--delete)", () => {
  const b = mirrorBox();
  seed(b);
  firstPass(b);
  fs.unlinkSync(b.rem(NAMES[0]));
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(b.loc(NAMES[0])));
  assert.ok(fs.existsSync(b.loc("logcurrent.log")));
});

test("rsync_mmb.sh: directory times are not set from the device", () => {
  const b = mirrorBox();
  seed(b);
  firstPass(b);
  const dir = nodePath.join(b.dest, "host_logfiles");
  touch(dir, OLD);
  assert.equal(b.run().status, 0);
  assert.equal(sec(dir), Math.floor(OLD.getTime() / 1000), "dir mtime was set from the source");
});

// SME18368: newly written rmmu files are briefly unreadable on its MMB. That
// must stay a partial (code 23, rsync_partial) with everything else synced,
// classified exactly as the pre-0db5f98 script's output.
test("rsync_mmb.sh: an unreadable remote file still classifies as rsync_partial", (t) => {
  if (process.getuid && process.getuid() === 0) return t.skip("root can read mode-000 files");
  const was = spawnSync("git", ["show", "19b5904:read/sh/rsync_mmb.sh"], {
    cwd: nodePath.join(__dirname, ".."),
    encoding: "utf8",
  }).stdout;
  assert.ok(was, "pre-change script from git");
  const outs = [MIRROR_TEXT, was].map((text) => {
    const b = mirrorBox(text);
    seed(b);
    fs.chmodSync(put(b.rem("rmmu20261211085917.log"), "being written\n"), 0o000);
    const r = b.run();
    assert.equal(r.status, 23, r.stderr);
    assert.match(r.stderr, /send_files failed to open .*rmmu20261211085917\.log.*Permission denied/);
    assert.ok(fs.existsSync(b.loc("logcurrent.log")), "the rest still synced");
    return classify(r.stderr);
  });
  assert.equal(outs[0].error_category, "rsync_partial");
  assert.deepEqual(outs[0], outs[1]);
});

test("rsync_mmb.sh: -c and -z, no -t, --delete kept", () => {
  const [flags] = rsyncFlags(MIRROR_TEXT);
  assert.match(flags, /c/);
  assert.match(flags, /z/);
  assert.match(flags, /r/);
  assert.doesNotMatch(flags, /t/);
  assert.match(MIRROR_TEXT.replace(/^\s*#.*$/gm, ""), /^rsync [^\n]*--delete\b/m);
});

// ---------------------------------------------------------------------------
// Local copies out of the mirror
// ---------------------------------------------------------------------------
const runLocal = (script, args) =>
  spawnSync(nodePath.join(SH, script), args, { encoding: "utf8" });

test("rsync_pattern_local.sh: copies matching files; unchanged or re-stamped untouched; changed updated", () => {
  const base = tmp("philpat-");
  const src = nodePath.join(base, "host_logfiles");
  const dest = nodePath.join(base, "rmmu");
  const a = put(nodePath.join(src, "rmmu20261101000000.log"), "a\n", OLD);
  const bb = put(nodePath.join(src, "rmmu20261211000000.log"), "b\n");
  put(nodePath.join(src, "rmmu_magnet20261211000000.log"), "not this\n");
  touch(src, NEWER);
  const args = [src, dest, "rmmu[0-9]*.log"];
  let r = runLocal("rsync_pattern_local.sh", args);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(dest).sort(), ["rmmu20261101000000.log", "rmmu20261211000000.log"]);
  const la = nodePath.join(dest, "rmmu20261101000000.log");
  const lb = nodePath.join(dest, "rmmu20261211000000.log");
  touch(la, OLD);
  const before = stamp(la);
  touch(a, LATER); // re-stamped, same content
  put(bb, "b\nmore\n", LATER);
  touch(dest, OLD);
  r = runLocal("rsync_pattern_local.sh", args);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(stamp(la), before, "unchanged file rewritten or re-timed");
  assert.equal(fs.readFileSync(lb, "utf8"), "b\nmore\n");
  // The changed file's rename bumps the dir mtime to "now"; never the source's.
  assert.notEqual(sec(dest), sec(src), "dir mtime was set from the source");
});

for (const script of ["rsync_monitoring_local.sh", "rsync_logcurrent_local.sh"]) {
  test(`${script}: copies; an unchanged or re-stamped file is untouched; a changed one is updated`, () => {
    const base = tmp("phillocal-");
    const src = put(nodePath.join(base, "host_logfiles/logcurrent.log"), "line 1\n");
    const dest = nodePath.join(base, "out");
    fs.mkdirSync(dest);
    let r = runLocal(script, [src, dest]);
    assert.equal(r.status, 0, r.stderr);
    const out = nodePath.join(dest, "logcurrent.log");
    assert.equal(fs.readFileSync(out, "utf8"), "line 1\n");
    touch(out, OLD);
    const before = stamp(out);
    touch(src, LATER);
    r = runLocal(script, [src, dest]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(stamp(out), before, "unchanged file rewritten or re-timed");
    put(src, "line 1\nline 2\n", LATER);
    r = runLocal(script, [src, dest]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(out, "utf8"), "line 1\nline 2\n");
  });
}

test("rsync_monitoring_local.sh: still creates a missing destination", () => {
  const base = tmp("philmon-");
  const src = put(nodePath.join(base, "host_logfiles/monitoring_magnet.dat"), "x\n");
  const dest = nodePath.join(base, "monitoring");
  const r = runLocal("rsync_monitoring_local.sh", [src, dest]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(nodePath.join(dest, "monitoring_magnet.dat")));
});

test("local copy scripts: -c, no -t, no -z (a local copy: compression only costs CPU)", () => {
  for (const s of ["rsync_pattern_local.sh", "rsync_monitoring_local.sh", "rsync_logcurrent_local.sh"]) {
    const all = rsyncFlags(fs.readFileSync(nodePath.join(SH, s), "utf8"));
    assert.ok(all.length > 0, s);
    for (const f of all) {
      assert.match(f, /c/, `${s}: ${f}`);
      assert.doesNotMatch(f, /[tz]/, `${s}: ${f}`);
    }
  }
});
