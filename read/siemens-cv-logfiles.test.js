// read/siemens-cv-logfiles.test.js — read/sh/Siemens/siemens_cv_logfiles_zip.sh
// (SME10007, Artis via the Avante file server; port of PROD 03c1a9f + eaf7603).
// No network: lftp is a stub on PATH that "mirrors" from a local folder.
// Synthetic zips (python3 zipfile), fake credentials, a TEST-NET address.
// Run from the repo root:  node --test read/siemens-cv-logfiles.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync, execFileSync } = require("child_process");

const SCRIPT = nodePath.join(__dirname, "sh/Siemens/siemens_cv_logfiles_zip.sh");
const PREFIX = "XA160418_";
const FAKE_PW = "fake-pass-siemens";

// stub lftp: logs its argv and the password it was handed by env, copies the
// "remote" zips into the local zip dir, exits $STUB_RC.
const LFTP = `#!/bin/bash
printf '%s\\n' "$@" > "$STUB_LOG"
printf '%s' "$LFTP_PASSWORD" > "$STUB_PWLOG"
[ "\${STUB_RC:-0}" = 0 ] || { echo "mirror: Fatal error: max-retries exceeded" >&2; exit "$STUB_RC"; }
cp -p "$STUB_SRC"/*_LogFiles.zip "$STUB_DST"/ 2>/dev/null
exit 0
`;

const setup = () => {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "siecv-"));
  const bin = nodePath.join(root, "bin");
  const src = nodePath.join(root, "remote");
  const sys = nodePath.join(root, "SME10007");
  for (const d of [bin, src]) fs.mkdirSync(d);
  fs.writeFileSync(nodePath.join(bin, "lftp"), LFTP, { mode: 0o755 });
  // a remote zip for day `zipDate` holding AppEventLogs { day: text }
  const remoteZip = (zipDate, logs, extra = {}) => {
    const stage = fs.mkdtempSync(nodePath.join(os.tmpdir(), "siecv-src-"));
    const top = `${PREFIX}${zipDate}_LogFiles`;
    const names = [];
    for (const [day, text] of Object.entries(logs)) {
      const n = `${top}/Event_Logs/${PREFIX}${day}_AppEventLog.txt`;
      fs.mkdirSync(nodePath.dirname(nodePath.join(stage, n)), { recursive: true });
      fs.writeFileSync(nodePath.join(stage, n), text);
      names.push(n);
    }
    for (const [n, text] of Object.entries(extra)) {
      fs.mkdirSync(nodePath.dirname(nodePath.join(stage, n)), { recursive: true });
      fs.writeFileSync(nodePath.join(stage, n), text);
      names.push(n);
    }
    const out = nodePath.join(src, `${top}.zip`);
    execFileSync("python3", ["-I", "-c",
      "import zipfile,sys,os\nz=zipfile.ZipFile(sys.argv[1],'w')\nfor n in sys.argv[3:]: z.write(os.path.join(sys.argv[2],n), n)\nz.close()",
      out, stage, ...names]);
    fs.rmSync(stage, { recursive: true, force: true });
    return out;
  };
  const run = ({ rc = 0, args, env = {} } = {}) =>
    spawnSync(SCRIPT, args || ["192.0.2.20", "fakeuser", FAKE_PW, "/srv/ftp/arts", PREFIX, sys], {
      encoding: "utf8",
      env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, LFTP_PASSWORD: "",
        STUB_LOG: nodePath.join(root, "lftp.log"), STUB_PWLOG: nodePath.join(root, "pw.log"),
        STUB_SRC: src, STUB_DST: nodePath.join(sys, "LogFiles_zips"), STUB_RC: String(rc), ...env,
      },
    });
  const published = () => (fs.existsSync(sys) ? fs.readdirSync(sys).filter((n) => n.endsWith("_AppEventLog.txt")).sort() : []);
  const read = (day) => fs.readFileSync(nodePath.join(sys, `${PREFIX}${day}_AppEventLog.txt`), "utf8");
  return { root, sys, run, remoteZip, published, read };
};

test("only complete days are published: a zip's own-day log waits for the next day's zip", () => {
  const t = setup();
  t.remoteZip("2026_11_09", { "2026_11_08": "nov8 full", "2026_11_09": "nov9 partial" });
  t.remoteZip("2026_11_10", { "2026_11_09": "nov9 full", "2026_11_10": "nov10 partial" });
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(t.published(), [`${PREFIX}2026_11_08_AppEventLog.txt`, `${PREFIX}2026_11_09_AppEventLog.txt`]);
  assert.equal(t.read("2026_11_08"), "nov8 full");
  assert.equal(t.read("2026_11_09"), "nov9 full");
  assert.match(r.stdout, /New complete day: .*2026_11_08/);
  assert.deepEqual(fs.readdirSync(nodePath.join(t.sys, "LogFiles_zips")).filter((n) => n.startsWith(".work")), []);
});

test("a second run re-extracts nothing (markers) and is silent on stderr", () => {
  const t = setup();
  t.remoteZip("2026_11_09", { "2026_11_08": "nov8 full", "2026_11_09": "partial" });
  assert.equal(t.run().status, 0);
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.doesNotMatch(r.stdout, /New complete day/);
});

test("a published day is never overwritten: a differing copy is kept out and warned about", () => {
  const t = setup();
  t.remoteZip("2026_11_09", { "2026_11_08": "nov8 as parsed" });
  assert.equal(t.run().status, 0);
  t.remoteZip("2026_11_10", { "2026_11_08": "nov8 DIFFERENT", "2026_11_09": "nov9 full" });
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(t.read("2026_11_08"), "nov8 as parsed");
  assert.equal(t.read("2026_11_09"), "nov9 full");
  assert.match(r.stderr, /Kept existing .*2026_11_08.*differs/);
});

test("a corrupt zip: exit 1, no marker, so the next run retries it", () => {
  const t = setup();
  t.remoteZip("2026_11_09", { "2026_11_08": "nov8 full" });
  fs.writeFileSync(nodePath.join(t.root, "remote", `${PREFIX}2026_11_10_LogFiles.zip`), "PK\x03\x04 cut");
  const r = t.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Corrupt or incomplete zip, skipping: .*2026_11_10/);
  assert.deepEqual(t.published(), [`${PREFIX}2026_11_08_AppEventLog.txt`]);
  assert.deepEqual(fs.readdirSync(nodePath.join(t.sys, "LogFiles_zips/.extracted")), [`${PREFIX}2026_11_09_LogFiles.zip`]);
});

test("a zip without AppEventLog entries: exit 1, not marked", () => {
  const t = setup();
  t.remoteZip("2026_11_09", {}, { "other/readme.txt": "x" });
  const r = t.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No AppEventLog in zip/);
  assert.deepEqual(fs.readdirSync(nodePath.join(t.sys, "LogFiles_zips/.extracted")), []);
});

test("lftp failure: its status and stderr pass through; nothing extracted", () => {
  const t = setup();
  t.remoteZip("2026_11_09", { "2026_11_08": "nov8 full" });
  const r = t.run({ rc: 1 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /max-retries exceeded/); // matched by the existing connection regexes
  assert.match(r.stderr, /lftp mirror failed with status 1/);
  assert.deepEqual(t.published(), []);
});

test("no zips on the host: exit 1 with a message", () => {
  const t = setup();
  const r = t.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No XA160418_\*_LogFiles\.zip on host/);
});

test("password: never on lftp's command line; the caller's LFTP_PASSWORD wins, $3 is the fallback", () => {
  const t = setup();
  t.remoteZip("2026_11_09", { "2026_11_08": "x" });
  assert.equal(t.run({ env: { LFTP_PASSWORD: "fake-from-env" } }).status, 0);
  assert.equal(fs.readFileSync(nodePath.join(t.root, "pw.log"), "utf8"), "fake-from-env");
  assert.equal(t.run().status, 0);
  assert.equal(fs.readFileSync(nodePath.join(t.root, "pw.log"), "utf8"), FAKE_PW);
  const argv = fs.readFileSync(nodePath.join(t.root, "lftp.log"), "utf8");
  assert.ok(!argv.includes(FAKE_PW), "password must not reach lftp's argv");
  assert.match(argv, /open --env-password -u 'fakeuser' sftp:\/\/192\.0\.2\.20;/);
  assert.match(argv, /set sftp:connect-program 'ssh [^']*-oStrictHostKeyChecking=accept-new[^']*'/);
  assert.match(argv, /set net:persist-retries 0;/);
});

test("lftp runs under an inner deadline below the wrapper's 840 s", () => {
  const code = fs.readFileSync(SCRIPT, "utf8").replace(/^\s*#.*$/gm, "");
  const m = code.match(/^timeout (\d+) lftp -c /m);
  assert.ok(m, "lftp is not wrapped in timeout");
  assert.ok(Number(m[1]) < 840, m[1]);
});

test("wrong argument count: exit 2", () => {
  const t = setup();
  assert.equal(t.run({ args: ["192.0.2.20", "u", "p"] }).status, 2);
});
