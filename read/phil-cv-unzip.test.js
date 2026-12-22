// read/phil-cv-unzip.test.js — every Philips CV daily dir that is pulled gets
// unzipped, on the ip_reset retry path as on the main run.
// Before: the retry (jobs/tunnel_reset/philips/philips_cv.js) pulled without
// unzipping; the next main run unzips only the newest dir, and hhm_rpp_philips
// skips a dir with no EventLog.txe for good -> data lost (SME20596
// daily_2026_12_08, 2026-12-10).
// No database, no Redis, no device: those modules are stubbed below; the
// end-to-end test runs the real grab + unzip wrappers and the real
// parse_event_zip.sh against a fake pull script in a scratch cwd.
// Run from the repo root:  node --test read/phil-cv-unzip.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");

// --- stubs, installed BEFORE anything requires them --------------------------
const stubModule = (rel, exports) => {
  const file = require.resolve(nodePath.join(__dirname, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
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
  add_to_online_queue: async () => {},
  add_to_redis_queue: async () => {},
  add_system_reset_totalizer: async () => {},
  update_last_dir_date: async () => {},
});
const CREDS = [{ id: "12", user_enc: "u", password_enc: "p" }];
stubModule("../sql/qf-provider", { get_hhm: async () => [], getHhmCreds: async () => CREDS });
stubModule("../util/encrypt/decrypt", { decrypt_string: (s) => s });
const previous = { last_phil_cv_daily: null, last_phil_cv_lod: null };
stubModule("../redis/redis_helpers", { get_previous_dir: async (_j, _r, _s, type) => previous[type] });

const listSlot = swappable("./exec-list_dirs");
const grabSlot = swappable("./exec-phil_cv_data_grab");
const unzipSlot = swappable("./exec-phil_cv_unzip");

const retry = require("../jobs/tunnel_reset/philips/philips_cv");
const { run_phil_cv } = require("../jobs/hhm/philips/philips_cv");
const { pullAndUnzipDailies } = require("../jobs/hhm/philips/phil_cv_dailies");

const newRunLog = () => ({ run_id: "t", log_events: [], timers: new Map() });
const tmpDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), "cvunzip-"));
const SYS = (script = "phil_cv_22.sh") => ({
  id: "SMETEST1", host_ip: "10.0.0.1", credentials_group: "12", acquisition_script: script,
});
const PREV = "daily_2026_11_27";
const NEW = ["daily_2026_12_08", "daily_2026_12_10"];
const LISTING = `Settings ${PREV} ${NEW.join(" ")}\n`;

// Record grab/unzip calls in order; `fail` = dirs whose fetch fails.
const record = (fail = []) => {
  const calls = [];
  grabSlot.impl = async (_j, _r, _sme, path, _s, args, type, _cdt, ip_reset) => {
    calls.push({ op: "grab", path, dir: args[3], type, ip_reset });
    if (fail.includes(args[3])) return false;
    // a successful fetch leaves Event.zip on disk, as the real script does
    const d = nodePath.join(process.cwd(), "files", _sme, args[3]);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(nodePath.join(d, "Event.zip"), "x");
    return ""; // "" = success (lftp prints nothing)
  };
  unzipSlot.impl = async (_j, _r, _sme, path, _s, dir) => void calls.push({ op: "unzip", path, dir });
  return calls;
};
const inCwd = async (cwd, fn) => {
  const was = process.cwd();
  process.chdir(cwd);
  try { return await fn(); } finally { process.chdir(was); }
};
const reset = () => {
  previous.last_phil_cv_daily = PREV;
  previous.last_phil_cv_lod = null;
  listSlot.impl = async () => LISTING;
  grabSlot.impl = grabSlot.real;
  unzipSlot.impl = unzipSlot.real;
};

// --- 1. the ip_reset retry path ------------------------------------------------

test("ip_reset retry: every new daily is pulled (ip_reset=true) and then unzipped", async () => {
  reset();
  const calls = record();
  await inCwd(tmpDir(), () => retry("j", newRunLog(), SYS(), "cdt", true));
  const D = "./read/sh/Philips/phil_cv_22.sh";
  const Z = "./read/sh/Philips/parse_event_zip.sh";
  assert.deepEqual(calls, [
    { op: "grab", path: D, dir: NEW[0], type: "last_phil_cv_daily", ip_reset: true },
    { op: "grab", path: D, dir: NEW[1], type: "last_phil_cv_daily", ip_reset: true },
    { op: "unzip", path: Z, dir: NEW[0] },
    { op: "unzip", path: Z, dir: NEW[1] },
  ]);
});

test("ip_reset retry: a dir whose fetch failed is NOT unzipped (its zip may be partial)", async () => {
  reset();
  const calls = record([NEW[0]]);
  await inCwd(tmpDir(), () => retry("j", newRunLog(), SYS(), "cdt", true));
  assert.deepEqual(calls.filter((c) => c.op === "unzip").map((c) => c.dir), [NEW[1]]);
  assert.equal(calls.filter((c) => c.op === "grab").length, 2, "the other dir is still pulled");
});

test("ip_reset retry: nothing new -> nothing pulled or unzipped", async () => {
  reset();
  listSlot.impl = async () => `Settings ${PREV}\n`;
  const calls = record();
  await inCwd(tmpDir(), () => retry("j", newRunLog(), SYS(), "cdt", true));
  assert.deepEqual(calls, []);
});

// --- 2. the main run: unchanged behaviour, now via the same helper ------------------

test("main run: new dailies pulled (ip_reset false); the sweep unzips the ones that landed", async () => {
  reset();
  const calls = record([NEW[1]]);
  const cwd = tmpDir();
  // previous dir already present locally -> no backfill re-pull
  fs.mkdirSync(nodePath.join(cwd, "files/SMETEST1", PREV), { recursive: true });
  for (const f of ["Event.zip", "EventLog.txe"]) fs.writeFileSync(nodePath.join(cwd, "files/SMETEST1", PREV, f), "x");
  await inCwd(cwd, () => run_phil_cv("j", newRunLog(), SYS(), CREDS, "cdt"));
  assert.deepEqual(calls.map((c) => [c.op, c.dir, c.ip_reset]), [
    ["grab", NEW[0], false],
    ["grab", NEW[1], false],
    ["unzip", NEW[0], undefined],
  ]);
});

test("helper: an empty-string stdout is a successful fetch; false and null are failures", async () => {
  reset();
  const out = { a: "", b: false, c: null, d: "ok" };
  grabSlot.impl = async (_j, _r, _s, _p, _sys, args) => out[args[3]];
  const unzipped = [];
  unzipSlot.impl = async (_j, _r, _s, _p, _sys, dir) => void unzipped.push(dir);
  const fetched = await pullAndUnzipDailies({
    job_id: "j", run_log: newRunLog(), system: SYS(), script: "x", user: "u", pass: "p",
    dirs: ["a", "b", "c", "d"], capture_datetime: "cdt",
  });
  assert.deepEqual(fetched, ["a", "d"]);
  assert.deepEqual(unzipped, ["a", "d"]);
});

// --- 3. end to end: what hhm_rpp_philips needs is on disk ---------------------------

test("ip_reset retry, real grab + unzip + parse_event_zip.sh: EventLog.txe in EVERY pulled dir", async () => {
  reset();
  const cwd = tmpDir();
  const sh = nodePath.join(cwd, "read/sh/Philips");
  fs.mkdirSync(sh, { recursive: true });
  fs.copyFileSync(nodePath.join(__dirname, "sh/Philips/parse_event_zip.sh"), nodePath.join(sh, "parse_event_zip.sh"));
  fs.chmodSync(nodePath.join(sh, "parse_event_zip.sh"), 0o755);
  // fake pull: same args as phil_cv_22.sh ($4 dir, $5 local store); writes
  // $5/$4/Event.zip holding an EventLog.txe that names the dir
  fs.writeFileSync(nodePath.join(sh, "fake_pull.sh"), `#!/bin/bash
set -ue
mkdir -p "$5/$4"
python3 -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('EventLog.txe', 'events of '+sys.argv[2]); z.close()" "$5/$4/Event.zip" "$4"
`, { mode: 0o755 });
  await inCwd(cwd, () => retry("j", newRunLog(), SYS("fake_pull.sh"), "cdt", true));
  for (const d of NEW) {
    const txe = nodePath.join(cwd, "files/SMETEST1", d, "EventLog.txe");
    assert.ok(fs.existsSync(txe), `${d}/EventLog.txe missing -> hhm_rpp_philips would skip it for good`);
    assert.equal(fs.readFileSync(txe, "utf8"), `events of ${d}`);
  }
});
