// read/phil-cv-sftp.test.js — Philips CV: listing (and LOD) over SFTP for
// phil_cv_22.sh systems; the existence check looks where the zips really land.
// Pins:
//   * transport selection: phil_cv_22.sh -> SFTP list + LOD; everything else FTP.
//   * the SFTP scripts are the phil_cv_22.sh transport verbatim (same ssh opts,
//     lftp settings, SaveDevData root, timeout).
//   * the REAL SFTP and FTP list scripts, run over the same tree, parse to the
//     same daily_* / lod_* lists (lftp `open file:///`: no network, no device).
//   * SFTP list failures look like the FTP list's and route the same way.
//   * run_phil_cv's existence check hits <cwd>/files/<SME> -- where the grab
//     writes and the unzip reads -- so a present zip is not re-pulled, and a
//     missing one still is.
// No database, no Redis, no device: those modules are stubbed below.
// Run from the repo root:  node --test read/phil-cv-sftp.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync } = require("child_process");

// --- stubs, installed BEFORE anything requires them --------------------------
const queued = { online: [], redis: [], totalizer: [] };
const stubModule = (rel, exports) => {
  const file = require.resolve(nodePath.join(__dirname, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
// Swap a real module for a recorder/fake per test; `real` stays callable.
const swappable = (rel) => {
  const file = require.resolve(nodePath.join(__dirname, rel));
  const real = require(file);
  const slot = { real, impl: real };
  require.cache[file].exports = (...a) => slot.impl(...a);
  return slot;
};
stubModule("../utils/db/pg-pool", { none: async () => {}, any: async () => [] });
stubModule("../utils/db/sql/pg-helpers", { pg_column_sets: {} });
stubModule("../redis", {
  add_to_online_queue: async (_j, _r, rec) => void queued.online.push(rec),
  add_to_redis_queue: async (_j, _r, sys) => void queued.redis.push(sys.id),
  add_system_reset_totalizer: async (_j, _r, rec) =>
    void queued.totalizer.push(rec.id),
  update_last_dir_date: async () => {},
});
stubModule("../sql/qf-provider", { get_hhm: async () => [], getHhmCreds: async () => [] });
stubModule("../util/encrypt/decrypt", { decrypt_string: (s) => s });
const previous = { last_phil_cv_daily: null, last_phil_cv_lod: null };
stubModule("../redis/redis_helpers", {
  get_previous_dir: async (_j, _r, _sme, type) => previous[type],
});

const listSlot = swappable("./exec-list_dirs");
const grabSlot = swappable("./exec-phil_cv_data_grab");
const unzipSlot = swappable("./exec-phil_cv_unzip");

const { philCvScripts, philCvLocalDir } = require("../util/tools/phil_cv_scripts");
const list_new_phil_cv_files = require("../util/tools/list_new_phil_cv_files");
const { list_new_daily_files, list_new_lod_files } = list_new_phil_cv_files;
const { run_phil_cv } = require("../jobs/hhm/philips/philips_cv");

const PH = nodePath.join(__dirname, "sh/Philips");
const read = (name) => fs.readFileSync(nodePath.join(PH, name), "utf8");
const SFTP_ROOT = "/cygdrive/c/ftproot/SaveDevData";
const newRunLog = () => ({ run_id: "t", log_events: [], timers: new Map() });
const reset = () => {
  for (const k of Object.keys(queued)) queued[k].length = 0;
  previous.last_phil_cv_daily = null;
  previous.last_phil_cv_lod = null;
  listSlot.impl = listSlot.real;
  grabSlot.impl = grabSlot.real;
  unzipSlot.impl = unzipSlot.real;
};
const tmpDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), "philcv-"));

// The REAL script with exactly two substitutions: open -> `open file:///`, and
// the SaveDevData cd re-rooted under `root`.
const offline = (name, open, cd, root, dir) => {
  let text = read(name);
  for (const s of [open, cd]) assert.equal(text.split(s).length - 1, 1, `${name}: ${s}`);
  text = text.replace(open, "open file:///;").replace(cd, `cd ${root}/SaveDevData;`);
  const p = nodePath.join(dir, name);
  fs.writeFileSync(p, text, { mode: 0o755 });
  return p;
};
const SFTP_OPEN = "open sftp://$2:$3@$1;";
const FTP_OPEN = "open ftp://$2:$3@$1;";
const ARGS = ["10.0.0.1", "user", "pw"];

// A device's SaveDevData, entries created out of name order (readdir order
// must not matter).
const ENTRIES = [
  "daily_2026_12_03", "lod_20260304_2024", "Trace", "daily_2026_11_11",
  "daily_2026_12_10", "lod_20251211_1805", "daily_2026_11_27",
];
const device = (entries = ENTRIES) => {
  const root = tmpDir();
  const sdd = nodePath.join(root, "SaveDevData");
  fs.mkdirSync(sdd);
  for (const e of entries) fs.mkdirSync(nodePath.join(sdd, e));
  fs.writeFileSync(nodePath.join(sdd, "Event.zip"), "x");
  return root;
};
const listBoth = (root) => {
  const dir = tmpDir();
  const sftp = offline("phil_cv_22_file_list.sh", SFTP_OPEN, `cd ${SFTP_ROOT};`, root, dir);
  const ftp = offline("phil_cv_file_list.sh", FTP_OPEN, "cd SaveDevData;", root, dir);
  const run = (p) => {
    const r = spawnSync(p, [...ARGS, "/unused"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "", "a clean listing writes nothing to stderr");
    return r.stdout;
  };
  return { sftp: run(sftp), ftp: run(ftp) };
};
const parse = async (listing, prev_daily, prev_lod) => ({
  daily: await list_new_daily_files("j", newRunLog(), "SMETEST1", prev_daily, listing),
  lod: await list_new_lod_files("j", newRunLog(), "SMETEST1", prev_lod, listing),
});

// --- 1. transport selection + script parity -----------------------------------

test("phil_cv_22.sh systems list + pull LOD over SFTP; all others keep FTP", () => {
  assert.deepEqual(philCvScripts({ acquisition_script: "phil_cv_22.sh" }), {
    transport: "sftp",
    list: "./read/sh/Philips/phil_cv_22_file_list.sh",
    lod: "./read/sh/Philips/phil_cv_22_lod.sh",
  });
  const ftp = {
    transport: "ftp",
    list: "./read/sh/Philips/phil_cv_file_list.sh",
    lod: "./read/sh/Philips/phil_cv_21_lod.sh",
  };
  for (const s of ["phil_cv_21.sh", undefined, null, "phil_cv_22.sh.bak"])
    assert.deepEqual(philCvScripts({ acquisition_script: s }), ftp, String(s));
  assert.deepEqual(philCvScripts(undefined), ftp);
  for (const t of Object.values(philCvScripts({ acquisition_script: "phil_cv_22.sh" })).slice(1))
    fs.accessSync(nodePath.resolve(__dirname, "..", t), fs.constants.X_OK);
});

test("SFTP list + LOD scripts use phil_cv_22.sh's transport verbatim", () => {
  const settings = (text) => {
    const m = text.match(/^timeout (\d+) lftp -c "(set sftp:connect-program '[^']+'); (.*?)open sftp:\/\/\$2:\$3@\$1;/ms);
    assert.ok(m, "timeout N lftp -c \"set sftp:connect-program ... open sftp://\"");
    // drop per-script extras so the shared transport can be compared
    const sets = m[3].replace(/set (xfer:clobber true|cmd:cls-default ''); ?/g, "");
    return { timeout: m[1], connect: m[2], sets };
  };
  const pull = settings(read("phil_cv_22.sh"));
  for (const name of ["phil_cv_22_file_list.sh", "phil_cv_22_lod.sh"]) {
    const text = read(name);
    const code = text.replace(/^#.*$/gm, "");
    assert.deepEqual(settings(name === "phil_cv_22_file_list.sh" ? text.replace(/^files=\$\(/m, "") : text), pull, name);
    assert.doesNotMatch(code, /(?<!s)ftp:\/\//, `${name}: no FTP`);
    assert.ok(code.includes(`cd ${SFTP_ROOT};`), `${name}: SaveDevData root`);
    assert.ok(read("phil_cv_22.sh").includes(`cd ${SFTP_ROOT}/$4;`), "pull uses the same root");
  }
  // LOD: phil_cv_21_lod.sh with only the transport changed.
  const tail = (t) => t.slice(t.indexOf("mirror -c")).trimEnd();
  assert.equal(tail(read("phil_cv_22_lod.sh")), tail(read("phil_cv_21_lod.sh")));
});

// --- 2. listing parity ---------------------------------------------------------

test("SFTP listing: bare names, name-sorted (no '/' suffix)", () => {
  const { sftp } = listBoth(device());
  assert.equal(sftp, [...ENTRIES, "Event.zip"].sort().join(" ") + "\n");
});

test("SFTP and FTP listings parse to the same daily_* / lod_* lists", async () => {
  const { sftp, ftp } = listBoth(device());
  const cases = [
    // [prev_daily, prev_lod, expected daily, expected lod]
    [null, null, ["daily_2026_12_10"], ["lod_20251211_1805"]],
    ["daily_2026_11_27", "lod_20251211_1805", ["daily_2026_12_03", "daily_2026_12_10"], ["lod_20260304_2024"]],
    ["daily_2026_12_10", "lod_20260304_2024", null, null],
    ["daily_2026_11_11", "lod_19990101_0000", ["daily_2026_11_27", "daily_2026_12_03", "daily_2026_12_10"], ["lod_20260304_2024"]],
  ];
  for (const [pd, pl, ed, el] of cases) {
    const a = await parse(sftp, pd, pl);
    const b = await parse(ftp, pd, pl);
    assert.deepEqual(a, b, `sftp vs ftp, prev=${pd}/${pl}`);
    assert.deepEqual(a, { daily: ed, lod: el }, `expected, prev=${pd}/${pl}`);
  }
});

test("newest daily is the LAST entry (no lod_ dirs, as on SME20596): nothing re-pulled", async () => {
  // Real SME20596 SFTP listing shape: "Settings daily_... daily_2026_12_10".
  const { sftp, ftp } = listBoth(device(["daily_2026_11_27", "Settings", "daily_2026_12_10"]));
  assert.match(sftp, /daily_2026_12_10\n$/, "last token carries the trailing newline");
  for (const listing of [sftp, ftp]) {
    assert.deepEqual(await parse(listing, "daily_2026_12_10", null), { daily: null, lod: null });
    assert.deepEqual((await parse(listing, "daily_2026_11_27", null)).daily, ["daily_2026_12_10"]);
  }
});

test("a lone daily dir is found with no Redis reference (names-only token 0)", async () => {
  assert.deepEqual(await parse("daily_2026_12_10\n", null, null), { daily: ["daily_2026_12_10"], lod: null });
  // FTP long/DOS formats unchanged by the i >= 0 loop
  const dos = "12-03-26  08:25PM  <DIR>  daily_2026_12_03 12-10-26  01:01PM  <DIR>  daily_2026_12_10";
  assert.deepEqual((await parse(dos, null, null)).daily, ["daily_2026_12_10"]);
});

// --- 3. failures route as before -------------------------------------------------

test("SFTP list failure: same stderr shape, same classification and routing as FTP", async () => {
  reset();
  // 127.0.0.1:22 in the test container: nothing listens -> refused. No device.
  const run_log = newRunLog();
  const sys = { id: "SMETEST1", acquisition_script: "phil_cv_22.sh" };
  const r = await list_new_phil_cv_files("j", run_log, sys.id, "127.0.0.1", "daily_2026_12_03", null, "u", "p", sys, "cdt");
  assert.deepEqual(r, { daily_files_to_pull: null, lod_files_to_pull: null });
  const start = run_log.log_events.find((e) => e.func === "list_new_phil_cv_files");
  assert.equal(start.note.transport, "sftp");
  const warn = run_log.log_events.find((e) => e.func === "exec_list_dirs" && e.type === "WARN");
  assert.ok(warn, "WARN exec_list_dirs, as for an FTP failure");
  assert.match(warn.note.stderr, /^cd: Fatal error: max-retries exceeded/);
  assert.equal(warn.note.error_category, "max_retries");
  assert.deepEqual(queued.redis, ["SMETEST1"]); // to ip:queue, as before
  assert.deepEqual(queued.totalizer, ["SMETEST1"]);
  assert.deepEqual(queued.online, []);
});

test("no new daily dir: a new lod_ dir is still listed (PROD 3ed085a)", async () => {
  reset();
  listSlot.impl = async () => "daily_2026_12_10 lod_20251211_1805 lod_20260304_2024\n";
  const sys = { id: "SMETEST1", acquisition_script: "phil_cv_22.sh" };
  const r = await list_new_phil_cv_files("j", newRunLog(), sys.id, "10.0.0.1", "daily_2026_12_10", "lod_20251211_1805", "u", "p", sys, "cdt");
  assert.deepEqual(r, { daily_files_to_pull: null, lod_files_to_pull: ["lod_20260304_2024"] });
});

test("list step picks its script by transport", async () => {
  reset();
  const seen = [];
  listSlot.impl = async (_j, _r, _sme, path) => (seen.push(path), "daily_2026_12_10\n");
  for (const s of ["phil_cv_22.sh", "phil_cv_21.sh"]) {
    const sys = { id: "SMETEST1", acquisition_script: s };
    await list_new_phil_cv_files("j", newRunLog(), sys.id, "10.0.0.1", null, null, "u", "p", sys, "cdt");
  }
  assert.deepEqual(seen, ["./read/sh/Philips/phil_cv_22_file_list.sh", "./read/sh/Philips/phil_cv_file_list.sh"]);
});

// --- 4. existence check: the real path ------------------------------------------

const CREDS = [{ id: "12", user_enc: "u", password_enc: "p" }];
const cvSystem = (script = "phil_cv_22.sh") => ({
  id: "SMETEST1", host_ip: "10.0.0.1", credentials_group: "12", acquisition_script: script,
});
const put = (dir, rel) => {
  fs.mkdirSync(nodePath.dirname(nodePath.join(dir, rel)), { recursive: true });
  fs.writeFileSync(nodePath.join(dir, rel), "x");
};
// Run run_phil_cv in a scratch cwd; record grab/unzip calls.
const runCv = async ({ listing, prevDaily, prevLod = null, setup = () => {}, script }) => {
  reset();
  previous.last_phil_cv_daily = prevDaily;
  previous.last_phil_cv_lod = prevLod;
  const calls = { grab: [], unzip: [] };
  listSlot.impl = async () => listing;
  // A successful fetch leaves Event.zip on disk, as the real script does: the
  // unzip sweep (CV-1b) unzips what is on disk, not what this run fetched.
  grabSlot.impl = async (_j, _r, sme, path, _s, args) => {
    calls.grab.push({ path, dir: args[3] });
    put(process.cwd(), `files/${sme}/${args[3]}/Event.zip`);
    return "";
  };
  unzipSlot.impl = async (_j, _r, _sme, _p, _s, dir) => void calls.unzip.push(dir);
  const cwd = tmpDir();
  const was = process.cwd();
  process.chdir(cwd);
  try {
    setup(cwd);
    await run_phil_cv("j", newRunLog(), cvSystem(script), CREDS, "cdt");
  } finally {
    process.chdir(was);
  }
  return calls;
};
const PREV = "daily_2026_11_27";
const NOTHING_NEW = `Settings ${PREV}\n`; // previous daily is the last entry

test("zip present at <cwd>/files/<SME>: not re-pulled, not re-unzipped", async () => {
  const calls = await runCv({
    listing: NOTHING_NEW, prevDaily: PREV,
    setup: (cwd) => {
      put(cwd, `files/SMETEST1/${PREV}/Event.zip`);
      put(cwd, `files/SMETEST1/${PREV}/EventLog.txe`);
    },
  });
  assert.deepEqual(calls, { grab: [], unzip: [] });
});

test("zip only at the old files/files/<SME> path: re-pulled (that path is not checked)", async () => {
  const calls = await runCv({
    listing: NOTHING_NEW, prevDaily: PREV,
    setup: (cwd) => {
      put(cwd, `files/files/SMETEST1/${PREV}/Event.zip`);
      put(cwd, `files/files/SMETEST1/${PREV}/EventLog.txe`);
    },
  });
  assert.deepEqual(calls.grab, [{ path: "./read/sh/Philips/phil_cv_22.sh", dir: PREV }]);
  assert.deepEqual(calls.unzip, [PREV]);
});

test("zip missing: still re-pulled, then unzipped", async () => {
  const calls = await runCv({ listing: NOTHING_NEW, prevDaily: PREV });
  assert.deepEqual(calls.grab, [{ path: "./read/sh/Philips/phil_cv_22.sh", dir: PREV }]);
  assert.deepEqual(calls.unzip, [PREV]);
});

test("LOD pull uses the system's transport", async () => {
  const listing = `${PREV} daily_2026_12_08 lod_20251211_1805 lod_20260304_2024\n`;
  const setup = (cwd) => {
    put(cwd, `files/SMETEST1/${PREV}/Event.zip`);
    put(cwd, `files/SMETEST1/${PREV}/EventLog.txe`);
  };
  const lodOf = async (script) =>
    (await runCv({ listing, prevDaily: PREV, prevLod: "lod_20251211_1805", setup, script })).grab;
  assert.deepEqual(await lodOf("phil_cv_22.sh"), [
    { path: "./read/sh/Philips/phil_cv_22.sh", dir: "daily_2026_12_08" },
    { path: "./read/sh/Philips/phil_cv_22_lod.sh", dir: "lod_20260304_2024" },
  ]);
  assert.deepEqual(await lodOf("phil_cv_21.sh"), [
    { path: "./read/sh/Philips/phil_cv_21.sh", dir: "daily_2026_12_08" },
    { path: "./read/sh/Philips/phil_cv_21_lod.sh", dir: "lod_20260304_2024" },
  ]);
});

test("grab writes to, and unzip reads from, philCvLocalDir (the checked path)", async () => {
  reset();
  const dir = tmpDir();
  const out = nodePath.join(dir, "argv");
  const fake = nodePath.join(dir, "fake.sh");
  fs.writeFileSync(fake, `#!/bin/bash\nprintf '%s\\n' "$@" >> ${out}\n`, { mode: 0o755 });
  const cwd = tmpDir();
  const was = process.cwd();
  process.chdir(cwd);
  try {
    const sys = cvSystem();
    await grabSlot.real("j", newRunLog(), sys.id, fake, sys, ["10.0.0.1", "u", "p", PREV], "last_phil_cv_daily", "cdt");
    await unzipSlot.real("j", newRunLog(), sys.id, fake, sys, PREV);
    const argv = fs.readFileSync(out, "utf8").trim().split("\n");
    assert.equal(argv[4], philCvLocalDir("SMETEST1"), "grab: $5 = local dir");
    assert.equal(argv[5], nodePath.join(philCvLocalDir("SMETEST1"), PREV), "unzip: $1 = local dir/<daily>");
    assert.equal(philCvLocalDir("SMETEST1"), nodePath.join(cwd, "files", "SMETEST1"));
  } finally {
    process.chdir(was);
  }
});

// --- 5. LOD over SFTP mirrors + unpacks like the FTP one ---------------------------

test("phil_cv_22_lod.sh (offline) produces what phil_cv_21_lod.sh does", () => {
  const root = tmpDir();
  const lod = nodePath.join(root, "SaveDevData", "lod_20260304_2024");
  fs.mkdirSync(lod, { recursive: true });
  const py = spawnSync("python3", ["-c",
    "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('EventLog.txe', 'events'); z.close()",
    nodePath.join(lod, "Event.zip")]);
  assert.equal(py.status, 0, String(py.stderr));
  const outputs = {};
  for (const [name, open, cd] of [
    ["phil_cv_22_lod.sh", SFTP_OPEN, `cd ${SFTP_ROOT};`],
    ["phil_cv_21_lod.sh", FTP_OPEN, "cd /SaveDevData;"],
  ]) {
    const dir = tmpDir();
    const local = nodePath.join(dir, "SMETEST1");
    const r = spawnSync(offline(name, open, cd, root, dir), [...ARGS, "lod_20260304_2024", local], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    outputs[name] = {
      tree: spawnSync("find", [".", "-type", "f"], { cwd: local, encoding: "utf8" }).stdout.split("\n").sort(),
      txe: fs.readFileSync(nodePath.join(local, "lod_EventLog.txe"), "utf8"),
    };
  }
  assert.equal(outputs["phil_cv_22_lod.sh"].txe, "events");
  assert.deepEqual(outputs["phil_cv_22_lod.sh"], outputs["phil_cv_21_lod.sh"]);
});
