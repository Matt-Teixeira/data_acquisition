// read/ge-fetch-changes.test.js — GE pulls fetch only what changed.
//   * ge_mri_22_1.sh: rsync (delta) instead of scp. Runs the REAL script with
//     real sshpass + rsync; `ssh` on PATH is a fake that runs the remote side
//     locally (no network, no device), records its argv, and counts the bytes
//     the remote side sends back.
//   * ge_cv_21.sh: lftp mirror instead of mget. Runs the REAL script over
//     lftp's `open file:///` (same mirror/mget code, no network), next to the
//     pre-change script (from git) for parity.
// Run from the repo root:  node --test read/ge-fetch-changes.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { extractConnectionError, connection_regexes } = require("../util/tools/connection_regex");

const GE = nodePath.join(__dirname, "sh/GE");
const tmp = (p) => fs.mkdtempSync(nodePath.join(os.tmpdir(), p));
const md5 = (p) => crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex");
const OLD = new Date("2026-11-01T00:00:00Z");
const NEWER = new Date("2026-12-11T09:40:31Z");
const classify = (text) => extractConnectionError(text, connection_regexes);

// ---------------------------------------------------------------------------
// ge_mri_22_1.sh (rsync)
// ---------------------------------------------------------------------------
const MRI_TEXT = fs.readFileSync(nodePath.join(GE, "ge_mri_22_1.sh"), "utf8");
const REMOTE_LOG = '"$2@$1:/usr/g/service/log/"'; // the rsync source spec

// Fake ssh: log argv, drop options + host, run the remote command locally;
// count the bytes the "remote" sends (dd passes each read straight through).
const FAKE_SSH = `#!/bin/bash
set -o pipefail
printf '%s\\n' "$@" > "$FAKE_DIR/argv"
if [ "$FAKE_MODE" = badpw ]; then
  printf 'Password: ' > /dev/tty; read -r _ < /dev/tty
  printf 'Password: ' > /dev/tty; sleep 5; exit 255
fi
while [ $# -gt 0 ]; do
  case "$1" in -o|-l|-p) shift 2 ;; -*) shift ;; *) break ;; esac
done
shift   # user@host
# Count what the remote side sends: tee to a file, count after (synchronous).
# (A plain \`| cat\`-style pipe here makes rsync's generator see EOF early;
# tee does not -- verified, not understood, so the test pins tee.)
sh -c "$*" | tee "$FAKE_DIR/stream.$$"
wc -c < "$FAKE_DIR/stream.$$" >> "$FAKE_DIR/bytes"; rm -f "$FAKE_DIR/stream.$$"
`;

const mriBox = () => {
  const base = tmp("gemri-");
  const remote = nodePath.join(base, "remote/");
  const local = nodePath.join(base, "local");
  const bin = nodePath.join(base, "bin");
  for (const d of [remote, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(nodePath.join(bin, "ssh"), FAKE_SSH, { mode: 0o755 });
  assert.equal(MRI_TEXT.split(REMOTE_LOG).length - 1, 1, "one remote log dir");
  const script = nodePath.join(base, "ge_mri_22_1.sh");
  fs.writeFileSync(script, MRI_TEXT.replace(REMOTE_LOG, `"$2@$1:${remote}"`), { mode: 0o755 });
  const run = (mode = "") => {
    try { fs.unlinkSync(nodePath.join(base, "bytes")); } catch {}
    const r = spawnSync(script, ["10.0.0.1", "geuser", "placeholder", local], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SSHPASS: "pw", FAKE_DIR: base, FAKE_MODE: mode },
    });
    const bytesLog = fs.existsSync(nodePath.join(base, "bytes")) ? fs.readFileSync(nodePath.join(base, "bytes"), "utf8") : "";
    const bytes = bytesLog.split("\n").filter(Boolean).reduce((a, n) => a + Number(n), 0);
    return { ...r, bytes };
  };
  const put = (name, buf, mtime = NEWER) => {
    const p = nodePath.join(remote, name);
    fs.writeFileSync(p, buf);
    fs.utimesSync(p, mtime, mtime);
    return p;
  };
  const argv = () => fs.readFileSync(nodePath.join(base, "argv"), "utf8").trim().split("\n");
  const loc = (name) => nodePath.join(local, name);
  return { remote, local, run, put, argv, loc };
};
const rand = (n, seed) => {
  // deterministic incompressible bytes
  const out = Buffer.alloc(n);
  let h = crypto.createHash("sha256").update(String(seed)).digest();
  for (let i = 0; i < n; i += 32) {
    h.copy(out, i, 0, Math.min(32, n - i));
    h = crypto.createHash("sha256").update(h).digest();
  }
  return out;
};
const ok = (r) => assert.equal(r.status, 0, `rc=${r.status} stderr=${r.stderr}`);
const MB = 1024 * 1024;

test("ge_mri_22_1.sh: rsync -t over ssh with SSH_OPTS (incl. compression); no scp, no --append", () => {
  const code = MRI_TEXT.replace(/^#.*$/gm, "");
  assert.doesNotMatch(code, /\bscp\b/);
  assert.doesNotMatch(code, /--append/);
  assert.match(code, /^timeout 240 sshpass -e rsync -e "ssh \$\(echo \$SSH_OPTS\)" -t -r -O --stats \\$/m);
  assert.match(code, /^  --exclude='\*\/' --include='gesys\*\.log' --exclude='\*' "\$2@\$1:\/usr\/g\/service\/log\/" "\$4\/" >/m);
  const b = mriBox();
  b.put("gesys_sig410.log", rand(1000, 1));
  ok(b.run());
  const sshArgs = b.argv();
  const opts = MRI_TEXT.match(/^SSH_OPTS="([\s\S]*?)^"/m)[1].replace(/\\\n/g, " ").trim().split(/\s+/);
  assert.deepEqual(sshArgs.slice(0, opts.length), opts, "ssh gets every SSH_OPTS word, in order, as separate args");
  assert.ok(opts.includes("Compression=yes"));
  // rsync splits user@host into -l <user> <host>
  assert.deepEqual(sshArgs.slice(opts.length, opts.length + 3), ["-l", "geuser", "10.0.0.1"]);
  const remoteCmd = sshArgs.slice(opts.length + 3).join(" ");
  assert.match(remoteCmd, /^rsync --server --sender /);
  // csh-proof: nothing for the remote shell to glob (csh aborts on "No match.")
  assert.doesNotMatch(remoteCmd, /[*?[]/, remoteCmd);
});

test("ge_mri_22_1.sh: new file copied byte-identical, remote mtime kept; only gesys*.log", () => {
  const b = mriBox();
  const src = b.put("gesys_sig410.log", rand(3 * MB, 2));
  b.put("gesys_other.log", rand(1000, 3));
  b.put("not_gesys.txt", "x");
  fs.mkdirSync(nodePath.join(b.remote, "gesys_dir.log"));
  b.put("gesys_dir.log/gesys_nested.log", "x");
  const r = b.run();
  ok(r);
  assert.equal(r.stdout, "", "stats stay off stdout");
  assert.equal(md5(b.loc("gesys_sig410.log")), md5(src));
  assert.equal(fs.statSync(b.loc("gesys_sig410.log")).mtime.toISOString(), NEWER.toISOString());
  assert.deepEqual(fs.readdirSync(b.local).sort(), ["gesys_other.log", "gesys_sig410.log"]);
});

test("ge_mri_22_1.sh: unchanged file -> nothing re-sent, local file untouched", () => {
  const b = mriBox();
  b.put("gesys_sig410.log", rand(4 * MB, 4));
  ok(b.run());
  const ino = fs.statSync(b.loc("gesys_sig410.log")).ino;
  const r = b.run();
  ok(r);
  assert.ok(r.bytes < 4096, `unchanged run sent ${r.bytes} bytes`);
  assert.equal(fs.statSync(b.loc("gesys_sig410.log")).ino, ino, "not rewritten");
});

test("ge_mri_22_1.sh: grown in place -> only about the new tail is sent; result identical", () => {
  const b = mriBox();
  const first = rand(8 * MB, 5);
  b.put("gesys_sig410.log", first, OLD);
  ok(b.run());
  const grown = Buffer.concat([first, rand(200 * 1024, 6)]);
  const src = b.put("gesys_sig410.log", grown);
  const r = b.run();
  ok(r);
  assert.equal(md5(b.loc("gesys_sig410.log")), md5(src));
  assert.ok(r.bytes < 400 * 1024, `grown run sent ${r.bytes} bytes for a 200 KiB append to 8 MiB`);
  assert.equal(fs.statSync(b.loc("gesys_sig410.log")).mtime.toISOString(), NEWER.toISOString());
});

test("ge_mri_22_1.sh: rotated to a SMALLER, different file -> replaced, not kept stale", () => {
  const b = mriBox();
  b.put("gesys_sig410.log", rand(2 * MB, 7), OLD);
  ok(b.run());
  const src = b.put("gesys_sig410.log", rand(300 * 1024, 8));
  ok(b.run());
  assert.equal(md5(b.loc("gesys_sig410.log")), md5(src));
});

test("ge_mri_22_1.sh: no gesys*.log -> non-zero exit, rsync's own error, NOT a credentials error", () => {
  const b = mriBox();
  b.put("other.txt", "x");
  const r = b.run();
  assert.notEqual(r.status, 0);
  assert.equal(r.status, 23);
  assert.match(r.stderr, /rsync: \[sender\] link_stat .*gesys\*\.log.* failed: No such file or directory/);
  assert.doesNotMatch(r.stderr, /sshpass:/);
  assert.equal(r.stdout, "", "stats stay off stdout (the wrapper classifies stdout too)");
  const m = classify(r.stderr);
  assert.equal(m?.error_category, "rsync_source_missing", r.stderr);
  assert.equal(m.connection_error, false);
  // same meaning as the scp-era "No match" (file_missing): a file problem, not offline
  const was = classify("scp: No match."); // the classifier's file_missing entry
  assert.deepEqual([m.error_type, m.connection_error, m.successful_acquisition],
    [was.error_type, was.connection_error, was.successful_acquisition]);
});

test("ge_mri_22_1.sh: a rejected password still says so (sshpass exit 5 -> credentials)", () => {
  const b = mriBox();
  b.put("gesys_sig410.log", "x");
  const r = b.run("badpw");
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /sshpass: incorrect password \(exit 5\)/);
  assert.equal(classify(r.stderr).error_type, "credentials");
});

// ---------------------------------------------------------------------------
// ge_cv_21.sh (lftp mirror)
// ---------------------------------------------------------------------------
const CV_NAME = "ge_cv_21.sh";
const CV_NEW = fs.readFileSync(nodePath.join(GE, CV_NAME), "utf8");
const CV_OLD = spawnSync("git", ["show", "a18d574:read/sh/GE/ge_cv_21.sh"], { cwd: nodePath.join(__dirname, ".."), encoding: "utf8" }).stdout;
const CV_OPEN = "open ftp://$2:$3@$1;";
const CV_CD = "cd /C/Program\\ Files/GE\\ Medical\\ Systems/DL/Log/;";

const cvBox = (text = CV_NEW) => {
  const base = tmp("gecv-");
  const remote = nodePath.join(base, "Log");
  const local = nodePath.join(base, "local");
  fs.mkdirSync(remote);
  for (const s of [CV_OPEN, CV_CD]) assert.equal(text.split(s).length - 1, 1, s);
  const script = nodePath.join(base, CV_NAME);
  fs.writeFileSync(script, text.replace(CV_OPEN, "open file:///;").replace(CV_CD, `cd ${remote};`), { mode: 0o755 });
  const run = () => spawnSync(script, ["10.0.0.1", "u", "p", local], { encoding: "utf8" });
  const put = (content, mtime = NEWER) => {
    const p = nodePath.join(remote, "sysError.log");
    fs.writeFileSync(p, content);
    fs.utimesSync(p, mtime, mtime);
  };
  const loc = nodePath.join(local, "sysError.log");
  return { remote, local, run, put, loc };
};

test("ge_cv_21.sh: mirror + existence guard + mget fallback; temp file, no backups", () => {
  assert.ok(CV_OLD.includes("mget sysError.log -O $4"), "pre-change script read from git");
  const code = CV_NEW.replace(/^#.*$/gm, "");
  assert.match(code, /^mirror -r --no-perms -I sysError\.log \. \$4 && glob --exist sysError\.lo\[g\] \|\| mget sysError\.log -O \$4"$/m);
  assert.match(code, /set xfer:use-temp-file yes;/);
  assert.match(code, /set xfer:make-backup no;/);
  assert.match(code, /^timeout 240 lftp -c /m);
});

test("ge_cv_21.sh: new file fetched like mget did (content + remote mtime)", () => {
  for (const text of [CV_NEW, CV_OLD]) {
    const b = cvBox(text);
    b.put("errors v1\n");
    const r = b.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(b.loc, "utf8"), "errors v1\n");
    assert.equal(fs.statSync(b.loc).mtime.toISOString(), NEWER.toISOString(), text === CV_OLD ? "old" : "new");
  }
});

test("ge_cv_21.sh: unchanged -> not re-fetched; changed -> re-fetched", () => {
  const b = cvBox();
  b.put("errors v1\n", OLD);
  assert.equal(b.run().status, 0);
  const ino = fs.statSync(b.loc).ino;
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(fs.statSync(b.loc).ino, ino, "unchanged: local file untouched");
  b.put("errors v1\nerrors v2\n");
  assert.equal(b.run().status, 0);
  assert.equal(fs.readFileSync(b.loc, "utf8"), "errors v1\nerrors v2\n");
  assert.deepEqual(fs.readdirSync(b.local), ["sysError.log"], "no ~backup~ or .in.* left");
});

test("ge_cv_21.sh: missing sysError.log fails exactly as the old mget did", () => {
  const results = [CV_NEW, CV_OLD].map((text) => {
    const b = cvBox(text);
    fs.writeFileSync(nodePath.join(b.remote, "other.log"), "x");
    const r = b.run();
    return { status: r.status, stderr: r.stderr.replace(b.remote, "<R>") };
  });
  assert.equal(results[0].status, 1);
  assert.deepEqual(results[0], results[1]);
  assert.match(results[0].stderr, /^mget: Access failed: <R>\/sysError\.log: No such file or directory$/m);
});

test("ge_cv_21.sh: a stale local copy does not hide a missing remote file", () => {
  const b = cvBox();
  b.put("errors v1\n");
  assert.equal(b.run().status, 0);
  fs.unlinkSync(nodePath.join(b.remote, "sysError.log"));
  const r = b.run();
  assert.equal(r.status, 1, "remote file gone -> failure, even though a local copy exists");
  assert.match(r.stderr, /mget: Access failed: .*sysError\.log: No such file or directory/);
});

// ge_cv_21.sh: sysErrorPrev.log (port of PROD da90c48), mirrored changed-only
// in the same session before sysError.log.
const putPrev = (b, content, mtime = NEWER) => {
  const p = nodePath.join(b.remote, "sysErrorPrev.log");
  fs.writeFileSync(p, content);
  fs.utimesSync(p, mtime, mtime);
};
const locPrev = (b) => nodePath.join(b.local, "sysErrorPrev.log");

test("ge_cv_21.sh: sysErrorPrev.log mirrored before sysError.log; exit status stays sysError.log's", () => {
  const code = CV_NEW.replace(/^#.*$/gm, "");
  assert.match(code, /^mirror -r --no-perms -I sysErrorPrev\.log \. \$4;\nmirror -r --no-perms -I sysError\.log /m);
});

test("ge_cv_21.sh: sysErrorPrev.log fetched with its remote mtime; unchanged -> not re-fetched", () => {
  const b = cvBox();
  b.put("errors v1\n");
  putPrev(b, "old generation\n", OLD);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(locPrev(b), "utf8"), "old generation\n");
  assert.equal(fs.statSync(locPrev(b)).mtime.toISOString(), OLD.toISOString());
  const ino = fs.statSync(locPrev(b)).ino;
  const r2 = b.run();
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stderr, "");
  assert.equal(fs.statSync(locPrev(b)).ino, ino, "unchanged: local copy untouched");
  putPrev(b, "next generation\n"); // a rotation
  assert.equal(b.run().status, 0);
  assert.equal(fs.readFileSync(locPrev(b), "utf8"), "next generation\n");
  assert.deepEqual(fs.readdirSync(b.local).sort(), ["sysError.log", "sysErrorPrev.log"], "no ~backup~ or .in.* left");
});

test("ge_cv_21.sh: no sysErrorPrev.log yet -> silent, exit 0", () => {
  const b = cvBox();
  b.put("errors v1\n");
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.deepEqual(fs.readdirSync(b.local), ["sysError.log"]);
});

test("ge_cv_21.sh: sysErrorPrev.log present but sysError.log missing -> still the old failure", () => {
  const b = cvBox();
  putPrev(b, "old generation\n");
  const r = b.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /mget: Access failed: .*sysError\.log: No such file or directory/);
});

test("ge_cv_21.sh: an unreadable sysErrorPrev.log does not change the exit status", { skip: process.getuid() === 0 && "root reads mode-000 files" }, () => {
  const b = cvBox();
  b.put("errors v1\n");
  putPrev(b, "old generation\n");
  fs.chmodSync(nodePath.join(b.remote, "sysErrorPrev.log"), 0o000);
  const r = b.run();
  fs.chmodSync(nodePath.join(b.remote, "sysErrorPrev.log"), 0o644);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(b.loc, "utf8"), "errors v1\n");
  assert.ok(!fs.existsSync(locPrev(b)));
});
