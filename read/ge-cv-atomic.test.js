// read/ge-cv-atomic.test.js — ge_cv_22*.sh publish sysError.log only after a
// completed transfer (port of PROD a5713d9). Runs the REAL scripts with
// sshpass faked on PATH: no network, no device.
// Run from the repo root:  node --test read/ge-cv-atomic.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync } = require("child_process");

const SCRIPTS = ["ge_cv_22.sh", "ge_cv_22_1.sh", "ge_cv_22_2.sh", "ge_cv_22_3.sh"];

// Fake sshpass: writes $FAKE_BODY to scp's destination (its last arg), then
// prints $FAKE_ERR to stderr and exits $FAKE_RC -- a cut transfer is a
// partial body + non-zero status.
const FAKE = `#!/bin/sh
for a; do last=$a; done
printf '%s' "$FAKE_BODY" > "$last"
[ -n "$FAKE_ERR" ] && printf '%s\\n' "$FAKE_ERR" >&2
exit "\${FAKE_RC:-0}"
`;
const run = (script, { body, rc = 0, err = "", setup = () => {} }) => {
  const base = fs.mkdtempSync(nodePath.join(os.tmpdir(), "gecv-"));
  const bin = nodePath.join(base, "bin");
  const out = nodePath.join(base, "SME00001");
  fs.mkdirSync(bin);
  fs.mkdirSync(out);
  fs.writeFileSync(nodePath.join(bin, "sshpass"), FAKE, { mode: 0o755 });
  setup(out);
  const r = spawnSync(nodePath.join(__dirname, "sh/GE", script), ["10.0.0.1", "geuser", "pw", out], {
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_BODY: body, FAKE_RC: String(rc), FAKE_ERR: err },
  });
  const files = fs.readdirSync(out).sort();
  const log = fs.existsSync(nodePath.join(out, "sysError.log"))
    ? fs.readFileSync(nodePath.join(out, "sysError.log"), "utf8")
    : null;
  fs.rmSync(base, { recursive: true, force: true });
  return { r, files, log };
};

for (const s of SCRIPTS) {
  test(`${s}: a completed transfer replaces sysError.log; no temp file left`, () => {
    const { r, files, log } = run(s, {
      body: "new full log",
      setup: (out) => fs.writeFileSync(nodePath.join(out, "sysError.log"), "old log"),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(log, "new full log");
    assert.deepEqual(files, ["sysError.log"]);
  });

  test(`${s}: a cut transfer keeps the previous sysError.log; scp's status and stderr pass through`, () => {
    const { r, files, log } = run(s, {
      body: "new par",
      rc: 1,
      err: "lost connection",
      setup: (out) => fs.writeFileSync(nodePath.join(out, "sysError.log"), "old log"),
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /lost connection/);
    assert.equal(log, "old log");
    assert.deepEqual(files, ["sysError.log"]);
  });

  test(`${s}: a timeout kill (124) publishes nothing on a first fetch`, () => {
    const { r, files, log } = run(s, { body: "par", rc: 124 });
    assert.equal(r.status, 124);
    assert.equal(log, null);
    assert.deepEqual(files, []);
  });

  test(`${s}: a killed run's temp file older than 2 h is swept; a recent one is kept`, () => {
    const { r, files } = run(s, {
      body: "x",
      setup: (out) => {
        const old = nodePath.join(out, ".sysError.log.part.111");
        fs.writeFileSync(old, "stale");
        const t = (Date.now() - 3 * 3600 * 1000) / 1000;
        fs.utimesSync(old, t, t);
        fs.writeFileSync(nodePath.join(out, ".sysError.log.part.222"), "another run, in flight");
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(files, [".sysError.log.part.222", "sysError.log"]);
  });
}
