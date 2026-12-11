// read/phil-mri-mirror.test.js — the Philips MRI MMB mirror keeps file times,
// so unchanged files are skipped instead of rewritten on every run.
//   * read/sh/rsync_mmb.sh (remote mirror, rsync -rtzO --delete): runs the REAL
//     script; `ssh` on PATH is a fake that runs the remote side locally (no
//     network, no device).
//   * read/sh/rsync_{pattern,monitoring,logcurrent}_local.sh (local copies out
//     of the mirror, rsync -t / -rtO): run the REAL scripts.
// -O (omit dir times): the mirror dirs are svc-owned; a dev-clone run (another
// uid) setting their times would get EPERM -> rsync code 23 -> a partial run.
// Without -t rsync never set dir times, so -O keeps that behaviour.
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
const sec = (p) => Math.floor(fs.statSync(p).mtimeMs / 1000);
const ino = (p) => fs.statSync(p).ino;
const put = (p, text, mtime = NEWER) => {
  fs.mkdirSync(nodePath.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  fs.utimesSync(p, mtime, mtime);
  return p;
};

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
  assert.equal(text.split(REMOTE_DIR).length - 1, 2, "remote dir (comment + command)");
  const script = nodePath.join(base, "rsync_mmb.sh");
  fs.writeFileSync(
    script,
    text.replace(KEY_SRC, `"${base}/key"`).split(`:${REMOTE_DIR} `).join(`:${remote} `),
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

const seed = (b) => {
  put(b.rem("rmmu20261101000000.log"), "old report\n", OLD);
  put(b.rem("monitoring_magnet.dat"), "2026-12-11 09:00:00 1.0\n");
  put(b.rem("logcurrent.log"), "line 1\n");
  fs.utimesSync(b.remote, NEWER, NEWER);
};

test("rsync_mmb.sh: first run mirrors files with the source's mtime", () => {
  const b = mirrorBox();
  seed(b);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  for (const n of ["rmmu20261101000000.log", "monitoring_magnet.dat", "logcurrent.log"]) {
    assert.equal(fs.readFileSync(b.loc(n), "utf8"), fs.readFileSync(b.rem(n), "utf8"), n);
    assert.equal(sec(b.loc(n)), sec(b.rem(n)), `${n} mtime`);
  }
});

test("rsync_mmb.sh: unchanged files are not rewritten (inode and mtime kept)", () => {
  const b = mirrorBox();
  seed(b);
  assert.equal(b.run().status, 0);
  const names = ["rmmu20261101000000.log", "monitoring_magnet.dat", "logcurrent.log"];
  const before = names.map((n) => [ino(b.loc(n)), sec(b.loc(n))]);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(names.map((n) => [ino(b.loc(n)), sec(b.loc(n))]), before);
});

test("rsync_mmb.sh: a grown file is updated, with the source's new mtime", () => {
  const b = mirrorBox();
  seed(b);
  assert.equal(b.run().status, 0);
  const later = new Date(NEWER.getTime() + 600_000);
  put(b.rem("logcurrent.log"), "line 1\nline 2\n", later);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(b.loc("logcurrent.log"), "utf8"), "line 1\nline 2\n");
  assert.equal(sec(b.loc("logcurrent.log")), sec(b.rem("logcurrent.log")));
});

test("rsync_mmb.sh: a file deleted on the device is removed locally (--delete)", () => {
  const b = mirrorBox();
  seed(b);
  assert.equal(b.run().status, 0);
  fs.unlinkSync(b.rem("rmmu20261101000000.log"));
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(b.loc("rmmu20261101000000.log")));
  assert.ok(fs.existsSync(b.loc("logcurrent.log")));
});

test("rsync_mmb.sh: directory times are left alone (-O), as before", () => {
  const b = mirrorBox();
  seed(b);
  assert.equal(b.run().status, 0);
  const dir = nodePath.join(b.dest, "host_logfiles");
  fs.utimesSync(dir, OLD, OLD);
  assert.equal(b.run().status, 0);
  assert.equal(sec(dir), Math.floor(OLD.getTime() / 1000), "dir mtime was set from the source");
});

// SME18368: newly written rmmu files are briefly unreadable on its MMB. That
// must stay a partial (code 23, rsync_partial) with everything else synced,
// classified exactly as the pre-change script's output.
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

test("rsync_mmb.sh: keeps -z and --delete on the remote mirror", () => {
  const cmd = MIRROR_TEXT.split("\n").find((l) => /^rsync /.test(l));
  assert.match(cmd, /--delete\b/);
  assert.match(cmd, / -rtzO /);
});

// ---------------------------------------------------------------------------
// Local copies out of the mirror
// ---------------------------------------------------------------------------
const runLocal = (script, args) =>
  spawnSync(nodePath.join(SH, script), args, { encoding: "utf8" });

test("rsync_pattern_local.sh: matching files copied with mtimes; unchanged kept; grown updated; dir times untouched", () => {
  const base = tmp("philpat-");
  const src = nodePath.join(base, "host_logfiles");
  const dest = nodePath.join(base, "rmmu");
  put(nodePath.join(src, "rmmu20261101000000.log"), "a\n", OLD);
  put(nodePath.join(src, "rmmu20261211000000.log"), "b\n");
  put(nodePath.join(src, "rmmu_magnet20261211000000.log"), "not this\n");
  fs.utimesSync(src, NEWER, NEWER);
  const args = [src, dest, "rmmu[0-9]*.log"];
  let r = runLocal("rsync_pattern_local.sh", args);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(dest).sort(), ["rmmu20261101000000.log", "rmmu20261211000000.log"]);
  const a = nodePath.join(dest, "rmmu20261101000000.log");
  const bb = nodePath.join(dest, "rmmu20261211000000.log");
  assert.equal(sec(a), sec(nodePath.join(src, "rmmu20261101000000.log")));
  const before = [ino(a), ino(bb)];
  fs.utimesSync(dest, OLD, OLD);
  put(nodePath.join(src, "rmmu20261211000000.log"), "b\nmore\n", new Date(NEWER.getTime() + 60_000));
  r = runLocal("rsync_pattern_local.sh", args);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(ino(a), before[0], "unchanged file rewritten");
  assert.equal(fs.readFileSync(bb, "utf8"), "b\nmore\n");
  assert.equal(sec(bb), sec(nodePath.join(src, "rmmu20261211000000.log")));
  // The grown file's rename bumps the dir's mtime to "now"; it must not be the source's.
  assert.notEqual(sec(dest), sec(src), "dir mtime was set from the source");
});

for (const script of ["rsync_monitoring_local.sh", "rsync_logcurrent_local.sh"]) {
  test(`${script}: copies with the source's mtime; an unchanged file is not rewritten`, () => {
    const base = tmp("phillocal-");
    const src = put(nodePath.join(base, "host_logfiles/logcurrent.log"), "line 1\n");
    const dest = nodePath.join(base, "out");
    fs.mkdirSync(dest);
    let r = runLocal(script, [src, dest]);
    assert.equal(r.status, 0, r.stderr);
    const out = nodePath.join(dest, "logcurrent.log");
    assert.equal(sec(out), sec(src));
    const before = ino(out);
    r = runLocal(script, [src, dest]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(ino(out), before, "unchanged file rewritten");
    put(src, "line 1\nline 2\n", new Date(NEWER.getTime() + 60_000));
    r = runLocal(script, [src, dest]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(out, "utf8"), "line 1\nline 2\n");
    assert.equal(sec(out), sec(src));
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

test("local copy scripts: no -z (local copy, compression only costs CPU)", () => {
  for (const s of ["rsync_pattern_local.sh", "rsync_monitoring_local.sh", "rsync_logcurrent_local.sh"]) {
    const code = fs.readFileSync(nodePath.join(SH, s), "utf8").replace(/^\s*#.*$/gm, "");
    const flags = code.match(/^\s*rsync\s+-(\w+)/gm) || [];
    assert.ok(flags.length > 0, s);
    for (const f of flags) assert.doesNotMatch(f, /z/, `${s}: ${f}`);
  }
});
