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
const nodePath = require("path");

const code = (rel) =>
  fs.readFileSync(nodePath.join(__dirname, "sh", rel), "utf8").replace(/^\s*#.*$/gm, "");

// lftp over sftp: the option must sit inside the ssh connect-program.
for (const rel of ["GE/ge_ct_22_1.sh", "GE/ge_ct_22_3.sh"]) {
  test(`${rel}: sftp connect-program requests compression`, () => {
    const m = code(rel).match(/set sftp:connect-program '([^']*)'/);
    assert.ok(m, "connect-program not found");
    assert.match(m[1], /^ssh\b/);
    assert.match(m[1], /(^|\s)-o ?Compression=yes(\s|$)/);
  });
}

// sshpass + scp/ssh/rsync: the option must be in SSH_OPTS, which every call uses.
for (const rel of ["GE/ge_mri_22_1.sh", "GE/ge_mri_22_4.sh"]) {
  test(`${rel}: SSH_OPTS requests compression and every ssh/scp/rsync call uses SSH_OPTS`, () => {
    const c = code(rel);
    const m = c.match(/^SSH_OPTS=([("])([\s\S]*?)^[)"]/m);
    assert.ok(m, "SSH_OPTS not found");
    assert.match(m[2], /-o ?Compression=yes(\s|\\|$)/m);
    const calls = c.match(/sshpass -e (ssh|scp|rsync) [^\n]*/g) || [];
    assert.ok(calls.length > 0);
    for (const call of calls) assert.match(call, /SSH_OPTS/, call);
  });
}
