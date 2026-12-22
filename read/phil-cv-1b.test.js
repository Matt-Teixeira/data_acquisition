// read/phil-cv-1b.test.js — Philips CV CV-1b (port of PROD 43888d9, 1c71e97,
// 60e91aa; hhm_rpp_philips PLAN-PHILIPS-CV-INSIGHTS.md §7.3, §7.12, §7.13):
//   1. util/tools/phil_cv_unzip_sweep.js: which daily folders still need unzipping
//   2. read/sh/Philips/parse_event_zip.sh: atomic, allowlisted publish of EventLog.txe
//   3. read/sh/Philips/phil_cv_21.sh / phil_cv_22.sh: staged download, Event.zip
//      published only when complete
//   4. run_phil_cv: the sweep runs every regular run, device reachable or not
// No network, no device, no DB/Redis: lftp / unzip / mv are stubs on PATH where
// needed, zips are synthetic (python3 zipfile), credentials are fake.
// Run from the repo root:  node --test read/phil-cv-1b.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync, execFileSync } = require("child_process");

// --- stubs for run_phil_cv, installed BEFORE anything requires them ----------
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
stubModule("../sql/qf-provider", { get_hhm: async () => [], getHhmCreds: async () => [] });
stubModule("../util/encrypt/decrypt", { decrypt_string: (s) => s });
const previous = { last_phil_cv_daily: null, last_phil_cv_lod: null };
stubModule("../redis/redis_helpers", { get_previous_dir: async (_j, _r, _s, type) => previous[type] });
const listSlot = swappable("./exec-list_dirs");
const grabSlot = swappable("./exec-phil_cv_data_grab");
const unzipSlot = swappable("./exec-phil_cv_unzip");

const { folders_to_unzip, scan_system_folder, WINDOW_DAYS } = require("../util/tools/phil_cv_unzip_sweep");
const { run_phil_cv } = require("../jobs/hhm/philips/philips_cv");

const PH = nodePath.join(__dirname, "sh/Philips");
const UNZIP = nodePath.join(PH, "parse_event_zip.sh");
const DAY = 24 * 3600 * 1000;
const OLD = new Date("2026-11-22T00:00:00Z"); // a fixed, old folder mtime
const tmpDir = (p = "cv1b-") => fs.mkdtempSync(nodePath.join(os.tmpdir(), p));
const mtime = (p) => fs.statSync(p).mtimeMs;

// Latin-1 bytes as the devices write them: 0xE1 separators, 0xA0, CRLF.
const TXE = Buffer.from("Acquisition\xe12026-11-25\xe107:01:17\xe1Information\xe120481\xe1Memo: a\xa0b\r\n", "latin1");
const SYS = Buffer.from("GSL Service\xe12026-11-25\xe107:00:54\xe1Information\xe10\xe1started.\r\n", "latin1");
const SEC = Buffer.from("Security\xe12026-11-25\xe107:00:00\xe1Information\xe14624\xe1logon\r\n", "latin1");

// Write `entries` ({ relative name: Buffer|string }) into a zip at `out`.
const makeZip = (out, entries) => {
  const src = tmpDir("cv1b-src-");
  for (const [n, b] of Object.entries(entries)) {
    fs.mkdirSync(nodePath.dirname(nodePath.join(src, n)), { recursive: true });
    fs.writeFileSync(nodePath.join(src, n), b);
  }
  execFileSync("python3", ["-I", "-c",
    "import zipfile,sys,os\nz=zipfile.ZipFile(sys.argv[1],'w')\nfor n in sys.argv[3:]: z.write(os.path.join(sys.argv[2],n), n)\nz.close()",
    out, src, ...Object.keys(entries)]);
  fs.rmSync(src, { recursive: true, force: true });
  return out;
};
const stubBin = (name, body) => {
  const bin = tmpDir("cv1b-bin-");
  fs.writeFileSync(nodePath.join(bin, name), body, { mode: 0o755 });
  return bin;
};

// --- 1. the sweep's selection ---------------------------------------------------

test("folders_to_unzip: Event.zip and no EventLog.txe, daily folders only, oldest first, both name formats", () => {
  const now = Date.now();
  const e = (name, has_zip, has_txe, age_days = 0) => ({ name, has_zip, has_txe, dir_mtime_ms: now - age_days * DAY });
  assert.deepEqual(folders_to_unzip([
    e("daily_2026_11_12", true, false), e("daily_20261111", true, false), e("daily_2026_11_10", true, true),
    e("daily_2026_11_13", false, false), e("lod_20261111_0900", true, false), e(".unzip_tmp.daily_2026_11_14.1", true, false),
  ], now), ["daily_20261111", "daily_2026_11_12"]);
});

test(`folders_to_unzip: only folders changed in the last ${WINDOW_DAYS} days, by folder mtime, not by name`, () => {
  const now = Date.now();
  const e = (name, age_days) => ({ name, has_zip: true, has_txe: false, dir_mtime_ms: now - age_days * DAY });
  assert.deepEqual(folders_to_unzip([
    e("daily_2026_12_01", WINDOW_DAYS + 1),    // fetched 31 days ago: left alone
    e("daily_2026_12_02", WINDOW_DAYS - 0.01), // just inside the window
    e("daily_2024_01_05", 0),                  // old name, fetched today (back after an outage)
  ], now), ["daily_2024_01_05", "daily_2026_12_02"]);
});

test("scan_system_folder reads the tree (dot folders and files skipped); a missing folder gives []", () => {
  const root = tmpDir();
  for (const [d, files] of Object.entries({ daily_2026_11_10: ["Event.zip", "EventLog.txe"], daily_2026_11_11: ["Event.zip"], daily_2026_11_13: [], ".incoming.daily_2026_11_14.9": ["Event.zip"] })) {
    fs.mkdirSync(nodePath.join(root, d));
    for (const f of files) fs.writeFileSync(nodePath.join(root, d, f), "x");
  }
  fs.writeFileSync(nodePath.join(root, "daily_2026_11_12"), "a plain file");
  assert.deepEqual(folders_to_unzip(scan_system_folder(root)), ["daily_2026_11_11"]);
  assert.deepEqual(scan_system_folder(nodePath.join(root, "missing")), []);
});

// --- 2. parse_event_zip.sh --------------------------------------------------------

// <root>/SME00001/<name>/Event.zip; the daily folder gets an old, fixed mtime.
const daily = (root, name, entries, raw) => {
  const dir = nodePath.join(root, "SME00001", name);
  fs.mkdirSync(dir, { recursive: true });
  if (raw) fs.writeFileSync(nodePath.join(dir, "Event.zip"), raw);
  else makeZip(nodePath.join(dir, "Event.zip"), entries);
  fs.utimesSync(dir, OLD, OLD);
  return dir;
};
const unzipRun = (dir, env = {}) => spawnSync(UNZIP, [dir], { encoding: "utf8", env: { ...process.env, ...env } });
const leftovers = (root) => fs.readdirSync(nodePath.join(root, "SME00001")).filter((n) => n.startsWith(".unzip_tmp"));
// a stub `mv` that fails (exit 73) when its target ends with `target`, else runs /bin/mv
const failingMv = (target) =>
  stubBin("mv", `#!/bin/bash\ncase "\${@: -1}" in *${target}) echo "mv: stub failure" >&2; exit 73;; esac\nexec /bin/mv "$@"\n`);

test("unzip: publishes EventLog.txe and EventLogSystem.txe byte for byte; no temp left", () => {
  const root = tmpDir();
  const dir = daily(root, "daily_2026_11_25", { "EventLog.txe": TXE, "EventLogSystem.txe": SYS });
  const r = unzipRun(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.readFileSync(nodePath.join(dir, "EventLog.txe")).equals(TXE));
  assert.ok(fs.readFileSync(nodePath.join(dir, "EventLogSystem.txe")).equals(SYS));
  assert.match(r.stdout, /published: .*EventLog\.txe/);
  assert.deepEqual(leftovers(root), []);
});

test("unzip: re-unzipping replaces EventLog.txe by rename (a new inode, never a half-written file)", () => {
  const dir = daily(tmpDir(), "daily_2026_11_25", { "EventLog.txe": TXE });
  assert.equal(unzipRun(dir).status, 0);
  const ino = fs.statSync(nodePath.join(dir, "EventLog.txe")).ino;
  assert.equal(unzipRun(dir).status, 0);
  assert.notEqual(fs.statSync(nodePath.join(dir, "EventLog.txe")).ino, ino);
});

for (const [name, make] of [
  ["a truncated zip", (root) => daily(root, "daily_2026_11_25", null, Buffer.from("PK\x03\x04 truncated download", "latin1"))],
  ["a zip without EventLog.txe", (root) => daily(root, "daily_2026_11_25", { "EventLogSystem.txe": SYS })],
]) {
  test(`unzip: ${name}: non-zero exit, nothing published, the daily folder's mtime unchanged, no temp left`, () => {
    const root = tmpDir();
    const dir = make(root);
    const r = unzipRun(dir);
    assert.notEqual(r.status, 0);
    assert.equal(fs.existsSync(nodePath.join(dir, "EventLog.txe")), false);
    assert.equal(mtime(dir), OLD.getTime());
    assert.deepEqual(leftovers(root), []);
  });
}

test("unzip: unzip dying mid-write (stub): nothing published, mtime unchanged, no temp left", () => {
  const root = tmpDir();
  const dir = daily(root, "daily_2026_11_25", { "EventLog.txe": TXE });
  const bin = stubBin("unzip", '#!/bin/bash\nfor ((i=1;i<=$#;i++)); do [ "${!i}" = "-d" ] && j=$((i+1)) && out="${!j}"; done\nprintf "Acq\\xe1half" > "$out/EventLog.txe"\nexit 50\n');
  const r = unzipRun(dir, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(r.status, 50);
  assert.equal(fs.existsSync(nodePath.join(dir, "EventLog.txe")), false);
  assert.equal(mtime(dir), OLD.getTime());
  assert.deepEqual(leftovers(root), []);
});

test("unzip: refuses a folder without Event.zip, a missing folder, and an empty argument (exit 2)", () => {
  const root = tmpDir();
  const dir = nodePath.join(root, "SME00001", "daily_2026_11_25");
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(unzipRun(dir).status, 2);
  assert.equal(unzipRun(nodePath.join(root, "nope")).status, 2);
  assert.equal(unzipRun("").status, 2);
});

test("unzip: EventLog.txe fails to move, twice: nothing published, the daily folder's mtime unchanged", () => {
  const root = tmpDir();
  const dir = daily(root, "daily_2026_11_25", { "EventLog.txe": TXE, "EventLogSystem.txe": SYS });
  const bin = failingMv("/EventLog.txe");
  for (let i = 0; i < 2; i++) {
    const r = unzipRun(dir, { PATH: `${bin}:${process.env.PATH}` });
    assert.equal(r.status, 73);
    assert.deepEqual(fs.readdirSync(dir), ["Event.zip"]); // the companion was not published either
    assert.equal(mtime(dir), OLD.getTime()); // the parser's 48 h clock keeps running
    assert.deepEqual(leftovers(root), []);
  }
});

test("unzip: a companion that fails after EventLog.txe: primary published, exit 0, the sweep won't retry", () => {
  const root = tmpDir();
  const dir = daily(root, "daily_2026_11_25", { "EventLog.txe": TXE, "EventLogSystem.txe": SYS });
  const bin = failingMv("/EventLogSystem.txe");
  const r = unzipRun(dir, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /EventLogSystem\.txe not published/);
  assert.ok(fs.readFileSync(nodePath.join(dir, "EventLog.txe")).equals(TXE));
  assert.deepEqual(folders_to_unzip(scan_system_folder(nodePath.join(root, "SME00001"))), []);
});

test("unzip: allowlist: the three known .txe files are published; a folder, a dot entry and others are not", () => {
  const root = tmpDir();
  const dir = nodePath.join(root, "SME00001", "daily_2026_11_25");
  fs.mkdirSync(nodePath.join(dir, "Trace"), { recursive: true });
  fs.writeFileSync(nodePath.join(dir, "Trace", "keep.txt"), "kept"); // a non-empty Trace/ already there
  makeZip(nodePath.join(dir, "Event.zip"), {
    "EventLog.txe": TXE, "EventLogSystem.txe": SYS, "EventLogSecurity.txe": SEC,
    ".export-info": "x", "other.bin": "x", "Trace/new.txt": "x",
  });
  const r = unzipRun(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["Event.zip", "EventLog.txe", "EventLogSecurity.txe", "EventLogSystem.txe", "Trace"]);
  assert.deepEqual(fs.readdirSync(nodePath.join(dir, "Trace")), ["keep.txt"]);
  assert.ok(fs.readFileSync(nodePath.join(dir, "EventLogSecurity.txe")).equals(SEC));
  assert.deepEqual(leftovers(root), []);
});

// --- 3. phil_cv_21.sh / phil_cv_22.sh: staged download ----------------------------

const FAKE = ["192.0.2.10", "fakeuser_cv", "fake-pass-cv"];
const DAILY = "daily_2026_11_25";
// stub lftp: finds `-O <dir>` in the command string, then acts by $STUB_LFTP
const LFTP = `#!/bin/bash
dir=$(printf '%s' "$2" | sed -n 's/.*-O \\([^;]*\\);.*/\\1/p')
printf '%s\\n' "$2" > "$STUB_LOG"
case "$STUB_LFTP" in
  ok) cp "$STUB_ZIP" "$dir/Event.zip"; exit 0 ;;
  cut) cp "$STUB_ZIP" "$dir/Event.zip"; echo "mget: Event.zip: Fatal error: max-retries exceeded" >&2; exit 1 ;;
  550) echo "mget: Access failed: 550 Event.zip: The system cannot find the file specified." >&2; exit 1 ;;
  empty) : > "$dir/Event.zip"; exit 0 ;;
  none) exit 0 ;;
esac
exit 9
`;
const grabEnv = () => {
  const root = tmpDir();
  const bin = nodePath.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(nodePath.join(bin, "lftp"), LFTP, { mode: 0o755 });
  const sys = nodePath.join(root, "SME00001");
  const grab = (script, mode, zip = "") =>
    spawnSync(nodePath.join(PH, script), [...FAKE, DAILY, sys], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LFTP: mode, STUB_ZIP: zip, STUB_LOG: nodePath.join(root, "lftp.log") },
    });
  const staging = () => (fs.existsSync(sys) ? fs.readdirSync(sys).filter((n) => n.startsWith(".incoming")) : []);
  const dailyDir = nodePath.join(sys, DAILY);
  const earlierAttempt = () => { fs.mkdirSync(dailyDir, { recursive: true }); fs.utimesSync(dailyDir, OLD, OLD); };
  const zip = (name, text) => makeZip(nodePath.join(root, name), { "EventLog.txe": Buffer.from(text, "latin1") });
  return { root, sys, grab, staging, dailyDir, earlierAttempt, zip };
};

for (const script of ["phil_cv_21.sh", "phil_cv_22.sh"]) {
  test(`${script}: a finished download becomes Event.zip; nothing staged is left; stderr empty`, () => {
    const g = grabEnv();
    const z = g.zip("full.zip", "full\xe1export\r\n");
    const r = g.grab(script, "ok", z);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.ok(fs.readFileSync(nodePath.join(g.dailyDir, "Event.zip")).equals(fs.readFileSync(z)));
    assert.deepEqual(g.staging(), []);
    assert.match(fs.readFileSync(nodePath.join(g.root, "lftp.log"), "utf8"), new RegExp(`mget Event.zip -O ${g.sys}/\\.incoming\\.${DAILY}\\.\\d+;`));
  });

  test(`${script}: a cut transfer whose bytes are a valid zip is never published; the next complete one is, and is unzipped`, () => {
    const g = grabEnv();
    g.earlierAttempt();
    const r = g.grab(script, "cut", g.zip("prefix.zip", "OLD\xe1revision\r\n"));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /max-retries exceeded/); // lftp's own message, classified as before
    assert.equal(fs.existsSync(nodePath.join(g.dailyDir, "Event.zip")), false);
    assert.equal(mtime(g.dailyDir), OLD.getTime());
    assert.deepEqual(g.staging(), []);
    assert.deepEqual(folders_to_unzip(scan_system_folder(g.sys)), []);
    // a later run: the transfer completes
    assert.equal(g.grab(script, "ok", g.zip("full.zip", "NEW\xe1complete\r\n")).status, 0);
    assert.deepEqual(folders_to_unzip(scan_system_folder(g.sys)), [DAILY]);
    assert.equal(spawnSync(UNZIP, [g.dailyDir]).status, 0);
    assert.equal(fs.readFileSync(nodePath.join(g.dailyDir, "EventLog.txe"), "latin1"), "NEW\xe1complete\r\n");
  });

  test(`${script}: 550 (the device never wrote the zip): lftp's error and status, nothing published, mtime unchanged`, () => {
    const g = grabEnv();
    g.earlierAttempt();
    const r = g.grab(script, "550");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /550 Event\.zip/);
    assert.deepEqual(fs.readdirSync(g.dailyDir), []);
    assert.equal(mtime(g.dailyDir), OLD.getTime());
    assert.deepEqual(g.staging(), []);
  });

  for (const mode of ["empty", "none"]) {
    test(`${script}: lftp exits 0 with ${mode} Event.zip: exit 1, nothing published`, () => {
      const g = grabEnv();
      g.earlierAttempt();
      const r = g.grab(script, mode);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /missing or empty; nothing published/);
      assert.deepEqual(fs.readdirSync(g.dailyDir), []);
      assert.deepEqual(g.staging(), []);
    });
  }

  test(`${script}: staging left by a killed run is removed after 2 h; a recent one (a run in flight) is kept`, () => {
    const g = grabEnv();
    fs.mkdirSync(g.sys, { recursive: true });
    const stale = nodePath.join(g.sys, ".incoming.daily_2026_11_20.111");
    const live = nodePath.join(g.sys, ".incoming.daily_2026_11_24.222");
    for (const d of [stale, live]) { fs.mkdirSync(d); fs.writeFileSync(nodePath.join(d, "Event.zip"), "part"); }
    const t = (Date.now() - 3 * 3600 * 1000) / 1000;
    fs.utimesSync(stale, t, t);
    const r = g.grab(script, "ok", g.zip("full.zip", "x"));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(g.staging(), [nodePath.basename(live)]);
  });
}

// --- 4. run_phil_cv: the sweep --------------------------------------------------------

test("run_phil_cv, device unreachable: the sweep unzips every pending folder in the window, oldest first", async () => {
  previous.last_phil_cv_daily = "daily_2026_11_13";
  previous.last_phil_cv_lod = null;
  listSlot.impl = async () => null; // listing failed: no connection
  const grabs = [];
  const unzips = [];
  grabSlot.impl = async (_j, _r, _s, _p, _sys, args) => (grabs.push(args[3]), false);
  unzipSlot.impl = async (_j, _r, _s, _p, _sys, dir) => void unzips.push(dir);
  const cwd = tmpDir();
  const sme = nodePath.join(cwd, "files", "SMETEST1");
  const mk = (name, files, age_days = 0) => {
    const d = nodePath.join(sme, name);
    fs.mkdirSync(d, { recursive: true });
    for (const f of files) fs.writeFileSync(nodePath.join(d, f), "x");
    const t = (Date.now() - age_days * DAY) / 1000;
    fs.utimesSync(d, t, t);
  };
  // 11_11 and 11_12: fetched by the ip_reset retry, its unzip failed; 11_10 done;
  // 11_13 (last acquired) present; 2025_01_01 pending but fetched 60 days ago
  mk("daily_2026_11_10", ["Event.zip", "EventLog.txe"]);
  mk("daily_2026_11_11", ["Event.zip"]);
  mk("daily_2026_11_12", ["Event.zip"]);
  mk("daily_2026_11_13", ["Event.zip", "EventLog.txe"]);
  mk("daily_2025_01_01", ["Event.zip"], 60);
  const was = process.cwd();
  process.chdir(cwd);
  try {
    await run_phil_cv("j", { run_id: "t", log_events: [], timers: new Map() },
      { id: "SMETEST1", host_ip: "192.0.2.10", credentials_group: "12", acquisition_script: "phil_cv_21.sh" },
      [{ id: "12", user_enc: "u", password_enc: "p" }], "cdt");
  } finally {
    process.chdir(was);
    listSlot.impl = listSlot.real;
    grabSlot.impl = grabSlot.real;
    unzipSlot.impl = unzipSlot.real;
  }
  assert.deepEqual(grabs, [], "last acquired dir's zip is present: no re-pull");
  assert.deepEqual(unzips, ["daily_2026_11_11", "daily_2026_11_12"]);
});
