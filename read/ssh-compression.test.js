// read/ssh-compression.test.js — the GE pulls this host runs over ssh ask for
// compression. Slow site links (SME21855 ~0.12-0.4 MB/s) carry text logs that
// gzip ~10x. Safe fallback: OpenSSH's client offers "zlib@openssh.com,none"
// and every SSH-2 server supports "none", so a server with compression off
// (or only pre-auth "zlib") negotiates "none" and the pull runs uncompressed
// (verified 2026-12-10 against a local OpenSSH 10.0 sshd, Compression
// no/yes/delayed, running these scripts unmodified).
// Run from the repo root:  node --test read/ssh-compression.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync } = require("child_process");

const code = (rel) =>
  fs.readFileSync(nodePath.join(__dirname, "sh", rel), "utf8").replace(/^\s*#.*$/gm, "");

// lftp over sftp: the option must sit inside the ssh connect-program.
const SFTP = ["GE/ge_ct_22_1.sh", "GE/ge_ct_22_2.sh", "GE/ge_ct_22_3.sh", "GE/ge_ct_22_4.sh"];
for (const rel of SFTP) {
  test(`${rel}: sftp connect-program requests compression`, () => {
    const m = code(rel).match(/set sftp:connect-program '([^']*)'/);
    assert.ok(m, "connect-program not found");
    assert.match(m[1], /^ssh\b/);
    assert.match(m[1], /(^|\s)-o ?Compression=yes(\s|$)/);
  });
}

// sshpass + scp/ssh/rsync: the option must be in SSH_OPTS, which every call uses.
const SSHPASS = [
  "GE/ge_mri_22.sh", "GE/ge_mri_22_1.sh", "GE/ge_mri_22_4.sh",
  "GE/ge_cv_22.sh", "GE/ge_cv_22_1.sh", "GE/ge_cv_22_2.sh", "GE/ge_cv_22_3.sh",
];
for (const rel of SSHPASS) {
  test(`${rel}: SSH_OPTS requests compression and every ssh/scp/rsync call uses SSH_OPTS`, () => {
    const c = code(rel);
    const m = c.match(/^SSH_OPTS=([("])([\s\S]*?)^[)"]/m);
    assert.ok(m, "SSH_OPTS not found");
    assert.match(m[2], /-o ?Compression=yes(\s|\\|$)/m);
    const calls = c.match(/sshpass -(?:e|p \S+) (ssh|scp|rsync)\b(?:[^\n]*\\\n)*[^\n]*/g) || [];
    assert.ok(calls.length > 0);
    for (const call of calls) assert.match(call, /SSH_OPTS/, call);
  });
}

// expect + ssh|tar: the option must be on the spawned ssh command.
for (const rel of ["GE/ge_mri_22_2.sh", "GE/ge_mri_22_3.sh"]) {
  test(`${rel}: spawned ssh requests compression`, () => {
    const m = code(rel).match(/^spawn [^\n]*bash -c "(ssh [^|]*)\|/m);
    assert.ok(m, "spawned ssh not found");
    assert.match(m[1], /(^|\s)-o ?Compression=yes(\s|$)/);
  });
}

// Run the REAL scripts with the transfer binary faked on PATH (no network, no
// device) and check the option reaches ssh's argv as written -- catches a
// quoting or line-continuation slip the static checks above cannot.
//   sftp scripts: fake lftp, check its connect-program.
//   sshpass scripts: fake sshpass, check the scp argv after it.
//   expect scripts: fake ssh, check its argv (it sends back an empty tar).
const FAKE = {
  lftp: `#!/bin/sh\nprintf '%s\\n' "$@" > "$FAKE_DIR/argv"\n`,
  sshpass: `#!/bin/sh\nprintf '%s\\n' "$@" > "$FAKE_DIR/argv"\n`,
  ssh: `#!/bin/sh\nprintf '%s\\n' "$@" > "$FAKE_DIR/argv"\ntar -cf - -T /dev/null\n`,
};
const runFaked = (rel, fake) => {
  const base = fs.mkdtempSync(nodePath.join(os.tmpdir(), "sshc-"));
  const bin = nodePath.join(base, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(nodePath.join(bin, fake), FAKE[fake], { mode: 0o755 });
  const r = spawnSync(nodePath.join(__dirname, "sh", rel), ["10.0.0.1", "geuser", "pw", nodePath.join(base, "out")], {
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SSHPASS: "pw", FAKE_DIR: base },
  });
  const argvFile = nodePath.join(base, "argv");
  assert.ok(fs.existsSync(argvFile), `${fake} was not called: ${r.stderr}`);
  const argv = fs.readFileSync(argvFile, "utf8").split("\n");
  fs.rmSync(base, { recursive: true, force: true });
  return { r, argv };
};
const hasCompression = (argv) =>
  argv.some((a, i) => a === "-oCompression=yes" || (a === "-o" && argv[i + 1] === "Compression=yes"));

for (const rel of ["GE/ge_ct_22_2.sh", "GE/ge_ct_22_4.sh"]) {
  test(`${rel}: run -> lftp's ssh connect-program carries Compression=yes`, () => {
    const { argv } = runFaked(rel, "lftp");
    const m = argv.join("\n").match(/set sftp:connect-program '([^']*)'/);
    assert.ok(m, "connect-program not passed to lftp");
    assert.ok(hasCompression(m[1].split(/\s+/)), m[1]);
  });
}

for (const rel of ["GE/ge_mri_22.sh", "GE/ge_cv_22.sh", "GE/ge_cv_22_1.sh", "GE/ge_cv_22_2.sh", "GE/ge_cv_22_3.sh"]) {
  test(`${rel}: run -> scp argv carries Compression=yes before the source`, () => {
    const { r, argv } = runFaked(rel, "sshpass");
    assert.equal(r.status, 0, r.stderr);
    const scp = argv.indexOf("scp");
    const src = argv.findIndex((a) => a.startsWith("geuser@10.0.0.1:"));
    assert.ok(scp >= 0 && src > scp, argv.join(" "));
    assert.ok(hasCompression(argv.slice(scp, src)), argv.join(" "));
  });
}

for (const rel of ["GE/ge_mri_22_2.sh", "GE/ge_mri_22_3.sh"]) {
  test(`${rel}: run -> ssh argv carries Compression=yes before the host`, () => {
    const { r, argv } = runFaked(rel, "ssh");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const host = argv.indexOf("geuser@10.0.0.1");
    assert.ok(host > 0, argv.join(" "));
    assert.ok(hasCompression(argv.slice(0, host)), argv.join(" "));
  });
}
