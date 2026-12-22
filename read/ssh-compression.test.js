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
// Each call appends its argv, one arg per line, then an END line.
const REC = `printf '%s\\n' "$@" END >> "$FAKE_DIR/argv"\n`;
const FAKE = {
  lftp: `#!/bin/sh\n${REC}`,
  // scp's destination is its last arg: create it (as a real copy would) unless
  // it is a directory -- the ge_cv_22* scripts publish only a file that landed.
  sshpass: `#!/bin/sh\nfor a; do last=$a; done\n[ -d "$last" ] || : > "$last"\n${REC}`,
  ssh: `#!/bin/sh\n${REC}tar -cf - -T /dev/null\n`,
};
const runFaked = (rel, fake, args = ["10.0.0.1", "geuser", "pw", null]) => {
  const base = fs.mkdtempSync(nodePath.join(os.tmpdir(), "sshc-"));
  const bin = nodePath.join(base, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(nodePath.join(bin, fake), FAKE[fake], { mode: 0o755 });
  const r = spawnSync(nodePath.join(__dirname, "sh", rel), args.map((a) => a ?? nodePath.join(base, "out")), {
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SSHPASS: "pw", FAKE_DIR: base },
  });
  const argvFile = nodePath.join(base, "argv");
  assert.ok(fs.existsSync(argvFile), `${fake} was not called: ${r.stderr}`);
  const calls = fs.readFileSync(argvFile, "utf8").split("\nEND\n").filter(Boolean).map((c) => c.split("\n"));
  fs.rmSync(base, { recursive: true, force: true });
  return { r, argv: calls[0], calls };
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

// ---------------------------------------------------------------------------
// Philips (same pattern). The phil_cv_21* family is FTP: nothing to set.
// ---------------------------------------------------------------------------
const P_SFTP = [
  "Philips/phil_ct_data_grab_1.sh", "Philips/phil_ct_data_grab_2.sh", "Philips/phil_ct_v2.sh",
  "Philips/phil_cv_22.sh", "Philips/phil_cv_22_file_list.sh", "Philips/phil_cv_22_lod.sh",
  "Philips/phil_mmb_data_test.sh",
];
// MRI grabs build their connect-program from _phil_mri_lib.sh's bundles.
const P_MRI_LIB = [1, 2, 3, 4, 5, 7, 8, 10].map((n) => `Philips/phil_mri_data_grab_${n}.sh`);
const P_SCP = ["Philips/phil_ct_data_grab_3.sh", "Philips/phil_mri_data_grab_9.sh"];

for (const rel of P_SFTP) {
  test(`${rel}: sftp connect-program requests compression`, () => {
    const m = code(rel).match(/set sftp:connect-program '([^']*)'/);
    assert.ok(m, "connect-program not found");
    assert.match(m[1], /^ssh\b/);
    assert.match(m[1], /(^|\s)-o ?Compression=yes(\s|$)/);
  });
}

test("Philips/_phil_mri_lib.sh: both ssh option bundles request compression", () => {
  const c = code("Philips/_phil_mri_lib.sh");
  for (const name of ["SSH_OPTS_MODERN", "SSH_OPTS_LEGACY"]) {
    const m = c.match(new RegExp(`^${name}='([^']*)'`, "m"));
    assert.ok(m, name);
    assert.match(m[1], /(^|\s)-oCompression=yes(\s|$)/, name);
  }
});

for (const rel of P_MRI_LIB) {
  test(`${rel}: sources the lib and uses one of its bundles`, () => {
    const c = code(rel);
    assert.match(c, /^source "\$\(dirname "\$0"\)\/_phil_mri_lib\.sh"/m);
    assert.match(c, /set sftp:connect-program 'ssh \$SSH_OPTS_(MODERN|LEGACY)'/);
  });
}

for (const rel of P_SCP) {
  test(`${rel}: every scp call requests compression`, () => {
    const calls = code(rel).match(/sshpass -(?:e|p \S+) scp\b[^\n]*/g) || [];
    assert.ok(calls.length > 0);
    for (const call of calls) assert.match(call, /-o ?Compression=yes(\s|$)/, call);
  });
}

// Run them. Post-processing after the fake transfer (chmod, unzip, mdb-tables)
// may fail; only the recorded argv matters here.
const cvArgs = ["10.0.0.1", "philips", "pw", "daily_2026_12_11", null];
for (const rel of [...P_SFTP, ...P_MRI_LIB]) {
  test(`${rel}: run -> lftp's ssh connect-program carries Compression=yes`, () => {
    const { calls } = runFaked(rel, "lftp", /phil_cv_22/.test(rel) ? cvArgs : undefined);
    for (const argv of calls) {
      const m = argv.join("\n").match(/set sftp:connect-program '([^']*)'/);
      assert.ok(m, "connect-program not passed to lftp");
      assert.ok(hasCompression(m[1].split(/\s+/)), m[1]);
    }
  });
}

for (const rel of P_SCP) {
  test(`${rel}: run -> every scp call carries Compression=yes before the source`, () => {
    const { calls } = runFaked(rel, "sshpass");
    assert.equal(calls.length, rel.endsWith("_9.sh") ? 3 : 1);
    for (const argv of calls) {
      const scp = argv.indexOf("scp");
      const src = argv.findIndex((a) => a.startsWith("geuser@10.0.0.1:"));
      assert.ok(scp >= 0 && src > scp, argv.join(" "));
      assert.ok(hasCompression(argv.slice(scp, src)), argv.join(" "));
    }
  });
}
