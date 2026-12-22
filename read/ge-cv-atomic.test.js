// read/ge-cv-atomic.test.js — ge_cv_22*.sh publish sysError.log only after a
// completed transfer (port of PROD a5713d9), and fetch sysErrorPrev.log after
// it (port of PROD da90c48). Runs the REAL scripts with sshpass faked on PATH:
// no network, no device.
// Run from the repo root:  node --test read/ge-cv-atomic.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync } = require("child_process");

const SCRIPTS = ["ge_cv_22.sh", "ge_cv_22_1.sh", "ge_cv_22_2.sh", "ge_cv_22_3.sh"];

// Fake sshpass: scp's source is its second-to-last arg, its destination the
// last. Writes a body to the destination, then exits with a status:
//   sysErrorPrev.log -> $FAKE_PREV_BODY / $FAKE_PREV_RC (stderr "prev failed")
//   anything else    -> $FAKE_BODY / $FAKE_RC (stderr $FAKE_ERR)
// A cut transfer is a partial body + non-zero status. Each source is logged.
const FAKE = `#!/bin/sh
for a; do src=$last; last=$a; done
printf '%s\\n' "$src" >> "$FAKE_CALLS"
case "$src" in
  *sysErrorPrev.log)
    printf '%s' "$FAKE_PREV_BODY" > "$last"
    [ "\${FAKE_PREV_RC:-0}" = 0 ] || echo "prev failed" >&2
    exit "\${FAKE_PREV_RC:-0}" ;;
esac
printf '%s' "$FAKE_BODY" > "$last"
[ -n "$FAKE_ERR" ] && printf '%s\\n' "$FAKE_ERR" >&2
exit "\${FAKE_RC:-0}"
`;
const run = (script, { body, rc = 0, err = "", prevBody = "prev log", prevRc = 0, setup = () => {} }) => {
  const base = fs.mkdtempSync(nodePath.join(os.tmpdir(), "gecv-"));
  const bin = nodePath.join(base, "bin");
  const out = nodePath.join(base, "SME00001");
  const callsFile = nodePath.join(base, "calls");
  fs.mkdirSync(bin);
  fs.mkdirSync(out);
  fs.writeFileSync(nodePath.join(bin, "sshpass"), FAKE, { mode: 0o755 });
  setup(out);
  const r = spawnSync(nodePath.join(__dirname, "sh/GE", script), ["10.0.0.1", "geuser", "pw", out], {
    encoding: "utf8",
    timeout: 20000,
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_CALLS: callsFile,
      FAKE_BODY: body, FAKE_RC: String(rc), FAKE_ERR: err, FAKE_PREV_BODY: prevBody, FAKE_PREV_RC: String(prevRc),
    },
  });
  const files = fs.readdirSync(out).sort();
  const read = (n) => (fs.existsSync(nodePath.join(out, n)) ? fs.readFileSync(nodePath.join(out, n), "utf8") : null);
  const calls = fs.existsSync(callsFile)
    ? fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean).map((s) => s.replace(/.*\//, ""))
    : [];
  const result = { r, files, log: read("sysError.log"), prev: read("sysErrorPrev.log"), calls };
  fs.rmSync(base, { recursive: true, force: true });
  return result;
};
const withOld = (out) => {
  fs.writeFileSync(nodePath.join(out, "sysError.log"), "old log");
  fs.writeFileSync(nodePath.join(out, "sysErrorPrev.log"), "old prev");
};

for (const s of SCRIPTS) {
  test(`${s}: a completed transfer replaces sysError.log, then sysErrorPrev.log is fetched; no temp file left`, () => {
    const { r, files, log, prev, calls } = run(s, { body: "new full log", prevBody: "new prev", setup: withOld });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.equal(log, "new full log");
    assert.equal(prev, "new prev");
    assert.deepEqual(calls, ["sysError.log", "sysErrorPrev.log"]);
    assert.deepEqual(files, ["sysError.log", "sysErrorPrev.log"]);
  });

  test(`${s}: a cut transfer keeps the previous files and skips sysErrorPrev.log; scp's status and stderr pass through`, () => {
    const { r, files, log, prev, calls } = run(s, { body: "new par", rc: 1, err: "lost connection", setup: withOld });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /lost connection/);
    assert.equal(log, "old log");
    assert.equal(prev, "old prev");
    assert.deepEqual(calls, ["sysError.log"]);
    assert.deepEqual(files, ["sysError.log", "sysErrorPrev.log"]);
  });

  test(`${s}: a timeout kill (124) publishes nothing on a first fetch`, () => {
    const { r, files } = run(s, { body: "par", rc: 124 });
    assert.equal(r.status, 124);
    assert.deepEqual(files, []);
  });

  test(`${s}: sysErrorPrev.log failing (none yet, or cut) changes neither the exit status, stderr, nor sysError.log`, () => {
    const { r, files, log, prev } = run(s, { body: "new full log", prevBody: "cut pr", prevRc: 1, setup: withOld });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "", "the Prev fetch's output is discarded");
    assert.equal(log, "new full log");
    assert.equal(prev, "old prev", "a failed Prev fetch never replaces the existing copy");
    assert.deepEqual(files, ["sysError.log", "sysErrorPrev.log"]);
  });

  test(`${s}: a killed run's temp files older than 2 h are swept; a recent one is kept`, () => {
    const { r, files } = run(s, {
      body: "x",
      setup: (out) => {
        const t = (Date.now() - 3 * 3600 * 1000) / 1000;
        for (const n of [".sysError.log.part.111", ".sysErrorPrev.log.part.111"]) {
          fs.writeFileSync(nodePath.join(out, n), "stale");
          fs.utimesSync(nodePath.join(out, n), t, t);
        }
        fs.writeFileSync(nodePath.join(out, ".sysError.log.part.222"), "another run, in flight");
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(files, [".sysError.log.part.222", "sysError.log", "sysErrorPrev.log"]);
  });

  test(`${s}: sysErrorPrev.log comes from the same remote folder as sysError.log`, () => {
    const code = fs.readFileSync(nodePath.join(__dirname, "sh/GE", s), "utf8").replace(/^\s*#.*$/gm, "");
    const src = [...code.matchAll(/:'([^']*)sysError(Prev)?\.log'/g)];
    assert.equal(src.length, 2);
    assert.equal(src[0][1], src[1][1]);
    assert.match(code, /^\s*timeout 120 sshpass -p \$3 scp \$SSH_OPTS .*sysErrorPrev\.log' "\$tmpp" >\/dev\/null 2>&1 &&$/m);
  });
}
