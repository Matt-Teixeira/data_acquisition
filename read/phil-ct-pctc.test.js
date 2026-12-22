// read/phil-ct-pctc.test.js — Philips CT PCT-C on DEV's pull/convert split:
//   read/sh/Philips/phil_ct_data_grab_1.sh  pull: lock, private staging, atomic Logger.mdb,
//                                            session deadlines, throttled Data_Logger.ls listing
//   read/sh/Philips/phil_ct_convert.sh      convert: legacy .output (byte-identical) + complete
//                                            .csv exports, all-or-nothing, atomic publish
// and how the runner (exec-hhm_data_grab -> exec-hhm_postprocess, via execHhmSystem) handles
// each outcome. Ported from PROD's jest suite (read/__tests__/phil_ct_data_grab_1.test.js).
//
// No network and no real scanner data: lftp, mdb-tables, mdb-export (and, per test, sort, sed,
// tr and flock) are stubs on PATH that produce small synthetic tables. Every script run goes
// through a wrapper that refuses to start unless lftp is the stub. Fake credentials, TEST-NET IP.
// Run from the repo root:  node --test read/phil-ct-pctc.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync, spawn } = require("child_process");

// --- module stubs for the runner block, installed BEFORE anything requires them ----------------
const queued = { online: [], redis: [], totalizer: [] };
const stubModule = (rel, exports) => {
  const file = require.resolve(nodePath.join(__dirname, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stubModule("../utils/db/pg-pool", { none: async () => {}, any: async () => [] });
stubModule("../utils/db/sql/pg-helpers", { pg_column_sets: {} });
stubModule("../redis", {
  add_to_online_queue: async (_j, _r, rec) => void queued.online.push(rec),
  add_to_redis_queue: async (_j, _r, sys) => void queued.redis.push(sys.id),
  add_system_reset_totalizer: async (_j, _r, rec) => void queued.totalizer.push(rec.id),
});
const { extractConnectionError, connection_regexes } = require("../util/tools/connection_regex");
const { runHhmJob } = require("../jobs/hhm/_shared");

const GRAB = nodePath.join(__dirname, "sh/Philips/phil_ct_data_grab_1.sh");
const CONVERT = nodePath.join(__dirname, "sh/Philips/phil_ct_convert.sh");
const FAKE = ["192.0.2.10", "fakeuser_ct", "fake-pass-ct"];
const classify = (s) => extractConnectionError(s, connection_regexes);

// --- synthetic tables (PROD's fixtures) --------------------------------------------------------
const EVENTS_RAW =
  "Type,Level,Module,TStampNum,DataTime,Msg,EAL,BLOB,EventTime\n" +
  '"EVENT_MINOR",4,"GSE",1,"2026/11/01 10:00:00.001","STUDY_STARTED was sent",,,"11/01/26 10:00:00"\n' +
  '"EVENT_MINOR",4,"GSE",2,"2026/11/01 10:00:01.002","Series 3 cancelled, due to X, in state Y",,,"11/01/26 10:00:01"\n' +
  '"EVENT_MINOR",4,"GSE",3,"2026/11/01 10:00:02.003__01","line one\nline two",,,"11/01/26 10:00:02"\n' +
  '"INFO",4,"Gantry",4,"2026/11/01 09:59:59.999","CStateShot","Yes",,"11/01/26 09:59:59"\n';
const EVENTS_CSV =
  "Type,Level,Module,TStampNum,DataTime,Msg,EAL,BLOB,EventTime\n" +
  '"EVENT_MINOR",4,"GSE",1,"2026/11/01 10:00:00.001","STUDY_STARTED was sent",,,"2026-11-01 10:00:00"\n' +
  '"EVENT_MINOR",4,"GSE",2,"2026/11/01 10:00:01.002","Series 3 cancelled, due to X, in state Y",,,"2026-11-01 10:00:01"\n' +
  '"EVENT_MINOR",4,"GSE",3,"2026/11/01 10:00:02.003__01","line one\\nline two",,,"2026-11-01 10:00:02"\n' +
  '"INFO",4,"Gantry",4,"2026/11/01 09:59:59.999","CStateShot","Yes",,"2026-11-01 09:59:59"\n';
const EAL_RAW =
  "DTime,Controller,DataType,LogNumber,TmStamp,ERR_TYPE,ErrNum,vxwErrNo,File,Line,Param1,Param2,Info,EalTime\n" +
  '"2026/11/01 10:00:00.001",1,"EAL",0,0,"FATAL",,0,,0,0,0,"Gen Shot120x200LO*","11/01/26 10:00:00"\n' +
  '"2026/11/01 09:00:00.500",0,"EAL",0,0,"WARN","S_DMC_SLIP_RING",0,"dmc.c",12,1,2,,"11/01/26 09:00:00"\n';
const EAL_CSV = EAL_RAW.replace(/"11\/01\/26 (\d\d:\d\d:\d\d)"/g, '"2026-11-01 $1"');
// Oracle: what the convert before PCT-C writes for these tables (comma / multi-line rows lost on purpose).
const EVENTS_OUTPUT_LEGACY =
  "Type,Level,Module,TStampNum,DataTime,Msg,EAL,BLOB,EventTime\n" +
  '"11/01/26 09:59:59" "INFO" 4 "Gantry" 4 "2026/11/01 09:59:59.999" "CStateShot" "Yes" \n' +
  '"11/01/26 10:00:00" "EVENT_MINOR" 4 "GSE" 1 "2026/11/01 10:00:00.001" "STUDY_STARTED was sent"  \n';
const EALINFO_OUTPUT_LEGACY =
  "DTime,Controller,DataType,LogNumber,TmStamp,ERR_TYPE,ErrNum,vxwErrNo,File,Line,Param1,Param2,Info,EalTime\n" +
  '"2026/11/01 09:00:00.500",0,"EAL",0,0,"WARN","S_DMC_SLIP_RING",0,"dmc.c",12,1,2,,"11/01/26 09:00:00"\n' +
  '"2026/11/01 10:00:00.001",1,"EAL",0,0,"FATAL",,0,,0,0,0,"Gen Shot120x200LO*","11/01/26 10:00:00"\n';

// --- tool stubs --------------------------------------------------------------------------------
const sh = (s) => s.replace(/^\n/, "");
// lftp: every call appended to lftp.calls. Download session (has mget) vs listing session.
const STUB_LFTP = sh(`
#!/bin/sh
printf '%s\\n----\\n' "$2" >> "$STUB_DIR/lftp.calls"
case "$2" in
  *mget*) ;;
  *) lst=$(printf '%s' "$2" | sed -n 's/.*cls -l > \\([^;]*\\)$/\\1/p' | tr -d ' ')
     if [ -n "\${STUB_LIST_FAIL:-}" ]; then
       echo "cd: Fatal error: max-retries exceeded (connect to host 192.0.2.10 port 22: Connection timed out)" >&2
       exit 1
     fi
     if [ -n "\${STUB_LIST_PARTIAL:-}" ]; then
       echo "-rw-r--r-- 1 svc none 1234 Nov  2 15:26 Logger.mdb" > "$lst"
       echo "cls: Fatal error: max-retries exceeded" >&2
       exit 1
     fi
     if [ -n "\${STUB_LIST_IGNORE_TERM:-}" ]; then trap '' TERM; sleep 30.5; fi
     if [ -n "\${STUB_LIST_RESISTANT_CHILD:-}" ]; then ( trap '' TERM; exec sleep 47.25 ) & sleep 30.5; fi
     echo "-rw-r--r-- 1 svc none 1234 Nov  2 15:26 Logger.mdb" > "$lst"
     echo "-rw-r--r-- 1 svc none 1234 Oct  1 08:00 Logger_old.mdb" >> "$lst"
     exit 0 ;;
esac
if [ "\${STUB_MODE:-ok}" = timeout ]; then
  echo "cd: Fatal error: max-retries exceeded (connect to host 192.0.2.10 port 22: Connection timed out)" >&2
  exit 1
fi
dest=$(printf '%s' "$2" | sed -n 's/.*mget Logger\\.mdb -O \\([^;]*\\);.*/\\1/p' | tr -d ' ')
[ -n "\${STUB_LFTP_SLEEP:-}" ] && sleep "$STUB_LFTP_SLEEP"
if [ -n "\${STUB_LFTP_RESISTANT_CHILD:-}" ]; then ( trap '' TERM; exec sleep 47.25 ) & : > "$STUB_DIR/started.\${STUB_MARK:-x}"; sleep 30.5; fi
if [ -n "\${STUB_LFTP_LEAVE_CHILD:-}" ]; then ( trap '' TERM; exec sleep 47.25 ) & fi
if [ -n "\${STUB_LFTP_HANDSHAKE:-}" ]; then
  : > "$STUB_DIR/started.$STUB_MARK"
  i=0; while [ ! -e "$STUB_DIR/release.$STUB_MARK" ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done
fi
if [ "\${STUB_MODE:-ok}" = empty ]; then : > "$dest/Logger.mdb"; else printf '%s mdb\\n' "\${STUB_MARK:-synthetic}" > "$dest/Logger.mdb"; fi
exit 0
`);
const STUB_MDB_TABLES = sh(`
#!/bin/sh
[ -n "\${STUB_TABLES_FAIL:-}" ] && { echo "EALInfo Events "; exit 1; }
echo "\${STUB_TABLES:-EALInfo Events }"
`);
// -e = the complete export; last arg = table, the one before it = the database. Records the
// database's content per call (export.seen). STUB_SWAP=<path>: the first call replaces that file
// (a grab publishing a new Logger.mdb mid-conversion). STUB_EXPORT_FAIL=<mode>:<table> fails.
const STUB_MDB_EXPORT = sh(`
#!/bin/sh
printf '%s|' "$@" >> "$STUB_DIR/export.calls"; echo >> "$STUB_DIR/export.calls"
eval "table=\\\${$#}"
eval "db=\\\${$(($# - 1))}"
cat "$db" >> "$STUB_DIR/export.seen"
if [ -n "\${STUB_SWAP:-}" ] && [ ! -e "$STUB_DIR/swapped" ]; then
  : > "$STUB_DIR/swapped"; printf 'swapped mdb\\n' > "$STUB_SWAP.new"; mv -f "$STUB_SWAP.new" "$STUB_SWAP"
fi
mode=legacy; [ "$1" = "-e" ] && mode=csv
[ "\${STUB_EXPORT_FAIL:-}" = "$mode:$table" ] && { echo "mdb-export: synthetic failure" >&2; exit 2; }
cat "$STUB_DIR/$table.$mode"
`);
const STUB_SORT = sh(`
#!/bin/sh
case "\${STUB_SORT_FAIL:-}:$*" in
  events:*ev.2*|eal:*eal.1*) cat "$@" > /dev/null; exit 2 ;;
esac
exec /usr/bin/sort "$@"
`);
const STUB_TIMEOUT = sh(`
#!/bin/sh
printf '%s|' "$1" "$2" "$3" "$4" >> "$STUB_DIR/timeout.calls"; echo >> "$STUB_DIR/timeout.calls"
exec /usr/bin/timeout "$@"
`);
const STUB_SED = sh(`
#!/bin/sh
case "\${STUB_SED_FAIL:-}:$*" in
  split:*tables.txt*) exit 4 ;;
  names:*tables.lines*) /usr/bin/sed "$@"; exit 4 ;;
esac
exec /usr/bin/sed "$@"
`);
const STUB_TR = sh(`
#!/bin/sh
if [ "\${STUB_TR_FAIL:-}" = csv ] && [ "$1" = "-d" ] && [ "$2" = '\\000' ]; then cat > /dev/null; exit 2; fi
exec /usr/bin/tr "$@"
`);

const writeExec = (p, body) => { fs.writeFileSync(p, body); fs.chmodSync(p, 0o755); };
const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "philct-"));
const stubDir = nodePath.join(tmp, "stub");
const flockErrDir = nodePath.join(tmp, "stub-flock");
fs.mkdirSync(stubDir);
fs.mkdirSync(flockErrDir);
writeExec(nodePath.join(stubDir, "lftp"), STUB_LFTP);
writeExec(nodePath.join(stubDir, "mdb-tables"), STUB_MDB_TABLES);
writeExec(nodePath.join(stubDir, "mdb-export"), STUB_MDB_EXPORT);
writeExec(nodePath.join(stubDir, "sort"), STUB_SORT);
writeExec(nodePath.join(stubDir, "tr"), STUB_TR);
writeExec(nodePath.join(stubDir, "timeout"), STUB_TIMEOUT);
writeExec(nodePath.join(stubDir, "sed"), STUB_SED);
writeExec(nodePath.join(flockErrDir, "flock"), "#!/bin/sh\nexit 69\n");
fs.writeFileSync(nodePath.join(stubDir, "Events.legacy"), EVENTS_RAW);
fs.writeFileSync(nodePath.join(stubDir, "Evts.legacy"), EVENTS_RAW);
fs.writeFileSync(nodePath.join(stubDir, "EALInfo.legacy"), EAL_RAW);
// the csv export carries a NUL byte, as real exports sometimes do; convert removes it
fs.writeFileSync(nodePath.join(stubDir, "Events.csv"), EVENTS_CSV.replace("STUDY_STARTED", "STUDY_\0STARTED"));
fs.writeFileSync(nodePath.join(stubDir, "EALInfo.csv"), EAL_CSV);
// wrapper: stubs first on PATH; refuses to start (exit 99) unless lftp is the stub
const wrap = (name, script) => {
  const p = nodePath.join(tmp, name);
  writeExec(p, [
    "#!/bin/sh",
    `PATH="\${STUB_EXTRA_PATH:+$STUB_EXTRA_PATH:}${stubDir}:$PATH"; STUB_DIR="${stubDir}"; export PATH STUB_DIR`,
    `[ "$(command -v lftp)" = "${stubDir}/lftp" ] || { echo "stub lftp not first on PATH" >&2; exit 99; }`,
    `exec "${script}" "$@"`,
    "",
  ].join("\n"));
  return p;
};
const grabW = wrap("grab-wrapper.sh", GRAB);
const convW = wrap("convert-wrapper.sh", CONVERT);

const killLeftovers = () => spawnSync("pkill", ["-KILL", "-u", String(process.getuid()), "-f", "^sleep (47\\.25|30\\.5)$"]);
const leftovers = () => spawnSync("pgrep", ["-u", String(process.getuid()), "-f", "^sleep 47\\.25$"], { encoding: "utf8" }).stdout.trim();
test.beforeEach(() => {
  for (const f of fs.readdirSync(stubDir)) {
    if (/^(lftp\.calls|export\.calls|export\.seen|timeout\.calls|swapped|started\..*|release\..*)$/.test(f)) fs.rmSync(nodePath.join(stubDir, f), { force: true });
  }
});
test.afterEach(killLeftovers);
test.after(() => { killLeftovers(); fs.rmSync(tmp, { recursive: true, force: true }); });

const waitFor = async (pred, ms = 10000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor: timed out");
    await new Promise((res) => setTimeout(res, 25));
  }
};
const lockHeld = (dir, lock = ".grab.lock") => spawnSync("flock", ["-n", nodePath.join(dir, lock), "true"]).status === 1;
let n = 0;
const sysDir = () => nodePath.join(tmp, `SME0${String(++n).padStart(4, "0")}`);
const childEnv = (env = {}, extraPath = "") => ({ ...process.env, STUB_EXTRA_PATH: extraPath, ...env });
const runGrab = (dir, env = {}, extraPath = "") =>
  spawnSync(grabW, [...FAKE, dir], { env: childEnv(env, extraPath), encoding: "utf8", timeout: 20000, killSignal: "SIGKILL" });
const runConv = (dir, env = {}, extraPath = "") =>
  spawnSync(convW, [dir], { env: childEnv(env, extraPath), encoding: "utf8", timeout: 20000, killSignal: "SIGKILL" });
const lftpCalls = () => {
  const p = nodePath.join(stubDir, "lftp.calls");
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n----\n").filter(Boolean) : [];
};
const read = (dir, f) => fs.readFileSync(nodePath.join(dir, f), "utf8");
const exists = (dir, f) => fs.existsSync(nodePath.join(dir, f));
const staging = (dir) => fs.readdirSync(dir).filter((f) => /^\.(incoming|convert\.[A-Za-z0-9]{6}$)/.test(f));
const GRAB_OUT = ["Logger.mdb", "Data_Logger.ls"];
const CONV_OUT = ["EALInfo.output", "Events.output", "EALInfo.csv", "Events.csv"];
const seed = (dir, files) => {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) fs.writeFileSync(nodePath.join(dir, f), `previous ${f}\n`);
};
const untouched = (dir, files) => {
  for (const f of files) assert.equal(read(dir, f), `previous ${f}\n`, f);
  assert.deepEqual(staging(dir), []);
};
const noCreds = (text) => { assert.ok(!text.includes(FAKE[1])); assert.ok(!text.includes(FAKE[2])); };
const holdLock = async (dir, lock = ".grab.lock") => {
  fs.mkdirSync(dir, { recursive: true });
  const holder = spawn("flock", [nodePath.join(dir, lock), "sleep", "10"], { detached: true, stdio: "ignore" });
  const exited = new Promise((res) => holder.on("exit", res));
  await waitFor(() => lockHeld(dir, lock));
  return async () => { process.kill(-holder.pid, "SIGTERM"); await exited; };
};
const mode = (dir, f) => fs.statSync(nodePath.join(dir, f)).mode & 0o777;
// a system dir holding a downloaded database, ready to convert
const withMdb = (content = "synthetic mdb\n") => {
  const dir = sysDir();
  fs.mkdirSync(dir);
  fs.writeFileSync(nodePath.join(dir, "Logger.mdb"), content);
  return dir;
};

test("safety: the stubs shadow the real tools in every wrapped run", () => {
  const tools = ["lftp", "mdb-export", "mdb-tables", "sort", "tr", "timeout", "sed"];
  const probe = wrap("probe.sh", "/bin/sh");
  const r = spawnSync(probe, ["-c", tools.map((t) => `command -v ${t}`).join("; ")], { env: childEnv(), encoding: "utf8" });
  assert.deepEqual(r.stdout.trim().split("\n"), tools.map((t) => nodePath.join(stubDir, t)));
});

// ============================== pull: phil_ct_data_grab_1.sh ==================================

test("grab success: Logger.mdb and the listing published 0644, stderr empty, no staging left", () => {
  const dir = sysDir();
  const r = runGrab(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(read(dir, "Logger.mdb"), "synthetic mdb\n");
  assert.match(read(dir, "Data_Logger.ls"), /Logger_old\.mdb/);
  for (const f of GRAB_OUT) assert.equal(mode(dir, f), 0o644, f);
  assert.deepEqual(staging(dir), []);
  // the pull does not convert: that is phil_ct_convert.sh
  for (const f of CONV_OUT) assert.ok(!exists(dir, f), f);
});

test("grab lftp: DEV's ssh options kept; download into private staging; listing is its own session", () => {
  const dir = sysDir();
  runGrab(dir);
  const [main, listing] = lftpCalls();
  for (const s of [main, listing]) {
    assert.match(s, /set net:max-retries 1; set net:persist-retries 0; set cmd:fail-exit yes;/);
    assert.match(s, /-oConnectTimeout=10 .*-oKexAlgorithms=diffie-hellman-group14-sha1 -oHostKeyAlgorithms=\+ssh-rsa'/);
  }
  assert.match(main, new RegExp(`cd /cygdrive/d/Data_Logger/;\\nmget Logger\\.mdb -O ${dir}/\\.incoming\\.[A-Za-z0-9]{6}; exit$`));
  assert.ok(!main.includes("cls"));
  assert.match(listing, new RegExp(`cd /cygdrive/d/Data_Logger/ && cls -l > ${dir}/\\.incoming\\.[A-Za-z0-9]{6}/Data_Logger\\.ls$`));
  assert.ok(!listing.includes("mget"));
});

test("grab connection failure: exit 1, 'Connection timed out' (a connection error), nothing changes", () => {
  const dir = sysDir();
  seed(dir, GRAB_OUT);
  const r = runGrab(dir, { STUB_MODE: "timeout" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Connection timed out/);
  assert.equal(classify(r.stderr)?.connection_error, true);
  untouched(dir, GRAB_OUT);
});

test("grab empty download: exit 1, not a connection error, previous Logger.mdb kept", () => {
  const dir = sysDir();
  seed(dir, GRAB_OUT);
  const r = runGrab(dir, { STUB_MODE: "empty" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /phil_ct: downloaded Logger\.mdb is empty; previous Logger\.mdb kept/);
  assert.equal(classify(r.stderr), null);
  noCreds(r.stderr);
  untouched(dir, GRAB_OUT);
});

for (const d of ["", "/"]) {
  test(`grab with no usable system directory (${JSON.stringify(d)}): exit 1 before any connection`, () => {
    const r = runGrab(d);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /phil_ct: no system directory given/);
    assert.deepEqual(lftpCalls(), []);
  });
}

test("grab with its lock held: exit 75, skipped, no connection, nothing changes", async () => {
  const dir = sysDir();
  seed(dir, GRAB_OUT);
  const release = await holdLock(dir);
  try {
    const r = runGrab(dir);
    assert.equal(r.status, 75);
    assert.match(r.stderr, /phil_ct: previous grab of this system still running; skipped/);
    assert.equal(classify(r.stderr), null);
    assert.deepEqual(lftpCalls(), []);
    untouched(dir, GRAB_OUT);
  } finally {
    await release();
  }
});

test("grab when flock itself fails: exit 1 (not a skip), no connection", () => {
  const dir = sysDir();
  seed(dir, GRAB_OUT);
  const r = runGrab(dir, {}, flockErrDir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /phil_ct: flock failed \(status 69\)/);
  assert.deepEqual(lftpCalls(), []);
  untouched(dir, GRAB_OUT);
});

test("grab under a restrictive umask: published files are still 0644", () => {
  const dir = sysDir();
  const r = spawnSync("sh", ["-c", 'umask 077; exec "$0" "$@"', grabW, ...FAKE, dir], { env: childEnv(), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  for (const f of GRAB_OUT) assert.equal(mode(dir, f), 0o644, f);
});

test("listing: skipped while fresh; repeated after 24 h and when the database shrank", () => {
  const dir = sysDir();
  const sessions = (env = {}) => {
    fs.rmSync(nodePath.join(stubDir, "lftp.calls"), { force: true });
    assert.equal(runGrab(dir, env).status, 0);
    return lftpCalls().length;
  };
  assert.equal(sessions(), 2);
  assert.equal(sessions(), 1);
  const old = new Date(Date.now() - 2 * 86400e3);
  fs.utimesSync(nodePath.join(dir, ".listing.attempt"), old, old);
  assert.equal(sessions(), 2);
  fs.writeFileSync(nodePath.join(dir, "Logger.mdb"), "x".repeat(1000)); // previous database larger
  assert.equal(sessions(), 2);
});

test("listing failure (whole or part-way): grab succeeds, stderr empty, previous listing kept", () => {
  for (const env of [{ STUB_LIST_FAIL: "1" }, { STUB_LIST_PARTIAL: "1" }]) {
    const dir = sysDir();
    seed(dir, GRAB_OUT);
    const r = runGrab(dir, env);
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "");
    assert.equal(read(dir, "Logger.mdb"), "synthetic mdb\n");
    assert.equal(read(dir, "Data_Logger.ls"), "previous Data_Logger.ls\n");
    assert.deepEqual(staging(dir), []);
  }
});

test("failed listings are throttled by attempt time, not retried every grab", () => {
  const dir = sysDir();
  seed(dir, GRAB_OUT);
  const counts = [];
  for (let i = 0; i < 3; i++) {
    fs.rmSync(nodePath.join(stubDir, "lftp.calls"), { force: true });
    assert.equal(runGrab(dir, { STUB_LIST_FAIL: "1" }).status, 0);
    counts.push(lftpCalls().length);
  }
  assert.deepEqual(counts, [2, 1, 1]);
});

test("a shrunk database (possible reset): listed now, retried hourly while failing, cleared on success", () => {
  const dir = sysDir();
  assert.equal(runGrab(dir).status, 0);
  const calls = (env) => { fs.rmSync(nodePath.join(stubDir, "lftp.calls"), { force: true }); assert.equal(runGrab(dir, env).status, 0); return lftpCalls().length; };
  fs.writeFileSync(nodePath.join(dir, "Logger.mdb"), "x".repeat(1000));
  assert.equal(calls({ STUB_LIST_FAIL: "1" }), 2);
  assert.ok(exists(dir, ".listing.reset_pending"));
  assert.equal(calls({ STUB_LIST_FAIL: "1" }), 1);
  const hourAgo = new Date(Date.now() - 61 * 60e3);
  fs.utimesSync(nodePath.join(dir, ".listing.attempt"), hourAgo, hourAgo);
  assert.equal(calls({}), 2);
  assert.ok(!exists(dir, ".listing.reset_pending"));
  fs.utimesSync(nodePath.join(dir, ".listing.attempt"), hourAgo, hourAgo);
  assert.equal(calls({}), 1);
});

test("download deadline: reported as 'Connection timed out', fast, nothing changes, lock free", () => {
  const dir = sysDir();
  seed(dir, GRAB_OUT);
  const t0 = Date.now();
  const r = runGrab(dir, { STUB_LFTP_SLEEP: "30", PHIL_CT_DL_TIMEOUT: "1", PHIL_CT_KILL_GRACE: "1" });
  assert.equal(r.status, 1);
  assert.equal(classify(r.stderr)?.connection_error, true);
  assert.ok(Date.now() - t0 < 8000);
  untouched(dir, GRAB_OUT);
  assert.equal(lockHeld(dir), false);
});

test("listing that ignores TERM is killed after the grace period; grab succeeds, lock free", () => {
  const dir = sysDir();
  const t0 = Date.now();
  const r = runGrab(dir, { STUB_LIST_IGNORE_TERM: "1", PHIL_CT_LIST_TIMEOUT: "1", PHIL_CT_KILL_GRACE: "1" });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, "");
  assert.ok(Date.now() - t0 < 8000);
  assert.equal(lockHeld(dir), false);
});

for (const [which, env, status] of [
  ["download", { STUB_LFTP_RESISTANT_CHILD: "1", PHIL_CT_DL_TIMEOUT: "1" }, 1],
  ["listing", { STUB_LIST_RESISTANT_CHILD: "1", PHIL_CT_LIST_TIMEOUT: "1" }, 0],
  ["successful download", { STUB_LFTP_LEAVE_CHILD: "1" }, 0],
]) {
  test(`${which}: a TERM-resistant child left by the session is killed; the lock is free`, () => {
    const dir = sysDir();
    const t0 = Date.now();
    const r = runGrab(dir, { ...env, PHIL_CT_KILL_GRACE: "1" });
    assert.equal(r.status, status, r.stderr);
    assert.ok(Date.now() - t0 < 10000);
    assert.equal(leftovers(), "");
    assert.equal(lockHeld(dir), false);
  });
}

test("collector killed while a TERM-resistant child holds the lock: cleaned up after limit + grace; next grab runs", async () => {
  const dir = sysDir();
  seed(dir, GRAB_OUT);
  const c = spawn(grabW, [...FAKE, dir], {
    env: childEnv({ STUB_LFTP_RESISTANT_CHILD: "1", STUB_MARK: "K", PHIL_CT_DL_TIMEOUT: "1", PHIL_CT_KILL_GRACE: "1" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pipesClosed = new Promise((res) => c.on("close", res));
  c.stdout.resume(); c.stderr.resume();
  await waitFor(() => fs.existsSync(nodePath.join(stubDir, "started.K")));
  process.kill(c.pid, "SIGKILL");
  const t0 = Date.now();
  await waitFor(() => !lockHeld(dir), 10000);
  assert.ok(Date.now() - t0 < 8000);
  await pipesClosed;
  assert.equal(leftovers(), "");
  for (const f of GRAB_OUT) assert.equal(read(dir, f), `previous ${f}\n`);
  assert.equal(staging(dir).length, 1);
  assert.equal(runGrab(dir).status, 0);
  assert.equal(read(dir, "Logger.mdb"), "synthetic mdb\n");
  assert.deepEqual(staging(dir), []);
});

test("orphaned download after the grab is killed: holds the lock and never reaches the next grab", async () => {
  const dir = sysDir();
  seed(dir, GRAB_OUT);
  const a = spawn(grabW, [...FAKE, dir], { env: childEnv({ STUB_LFTP_HANDSHAKE: "1", STUB_MARK: "A" }), stdio: "ignore" });
  const aExit = new Promise((res) => a.on("exit", res));
  await waitFor(() => fs.existsSync(nodePath.join(stubDir, "started.A")));
  a.kill("SIGKILL");
  await aExit;
  assert.equal(runGrab(dir, { STUB_MARK: "B" }).status, 75);
  assert.equal(read(dir, "Logger.mdb"), "previous Logger.mdb\n");
  fs.writeFileSync(nodePath.join(stubDir, "release.A"), "");
  await waitFor(() => !lockHeld(dir));
  assert.equal(runGrab(dir, { STUB_MARK: "B" }).status, 0);
  assert.equal(read(dir, "Logger.mdb"), "B mdb\n");
  assert.deepEqual(staging(dir), []);
});

for (const [env, expected] of [
  [{}, ["-k|15|240|lftp|", "-k|15|120|lftp|"]],
  [{ PHIL_CT_DL_TIMEOUT: "0", PHIL_CT_LIST_TIMEOUT: "000", PHIL_CT_KILL_GRACE: "9999999" }, ["-k|15|240|lftp|", "-k|15|120|lftp|"]],
  [{ PHIL_CT_DL_TIMEOUT: "1; rm -rf /", PHIL_CT_LIST_TIMEOUT: "-5", PHIL_CT_KILL_GRACE: "x" }, ["-k|15|240|lftp|", "-k|15|120|lftp|"]],
  [{ PHIL_CT_DL_TIMEOUT: "0030", PHIL_CT_LIST_TIMEOUT: "45", PHIL_CT_KILL_GRACE: "5" }, ["-k|5|30|lftp|", "-k|5|45|lftp|"]],
]) {
  test(`deadline settings ${JSON.stringify(env)} reach timeout as ${JSON.stringify(expected)}`, () => {
    const dir = sysDir();
    assert.equal(runGrab(dir, env).status, 0);
    assert.deepEqual(fs.readFileSync(nodePath.join(stubDir, "timeout.calls"), "utf8").trim().split("\n"), expected);
  });
}

// ============================== convert: phil_ct_convert.sh ===================================

test("convert success: legacy and complete exports published 0644, NUL removed, no staging", () => {
  const dir = withMdb();
  const r = runConv(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(read(dir, "Events.csv"), EVENTS_CSV);
  assert.equal(read(dir, "EALInfo.csv"), EAL_CSV);
  assert.equal(read(dir, "Events.csv").trimEnd().split("\n").length, 5); // one physical line per row
  for (const f of CONV_OUT) assert.equal(mode(dir, f), 0o644, f);
  assert.equal(read(dir, "Logger.mdb"), "synthetic mdb\n");
  assert.deepEqual(staging(dir), []);
});

test("convert: legacy .output files are byte-identical to the pre-PCT-C convert's output", () => {
  const dir = withMdb();
  assert.equal(runConv(dir).status, 0);
  assert.equal(read(dir, "Events.output"), EVENTS_OUTPUT_LEGACY);
  assert.equal(read(dir, "EALInfo.output"), EALINFO_OUTPUT_LEGACY);
});

test("convert: mdb-export gets exactly the legacy and complete-export arguments, from a snapshot", () => {
  const dir = withMdb();
  assert.equal(runConv(dir).status, 0);
  const calls = fs.readFileSync(nodePath.join(stubDir, "export.calls"), "utf8").trim().split("\n");
  const mdb = `${dir}/\\.convert\\.[A-Za-z0-9]{6}/Logger\\.mdb`;
  assert.equal(calls.length, 4);
  assert.match(calls[0], new RegExp(`^${mdb}\\|Events\\|$`));
  assert.match(calls[1], new RegExp(`^${mdb}\\|EALInfo\\|$`));
  assert.match(calls[2], new RegExp(`^-e\\|-b\\|strip\\|-T\\|%Y-%m-%d %H:%M:%S\\|${mdb}\\|EALInfo\\|$`));
  assert.match(calls[3], new RegExp(`^-e\\|-b\\|strip\\|-T\\|%Y-%m-%d %H:%M:%S\\|${mdb}\\|Events\\|$`));
});

test("convert: a grab publishing a new Logger.mdb mid-conversion does not mix databases", () => {
  const dir = withMdb("first mdb\n");
  const r = runConv(dir, { STUB_SWAP: nodePath.join(dir, "Logger.mdb") });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(nodePath.join(stubDir, "swapped")));
  assert.equal(read(dir, "Logger.mdb"), "swapped mdb\n");
  assert.equal(fs.readFileSync(nodePath.join(stubDir, "export.seen"), "utf8"), "first mdb\n".repeat(4));
});

for (const [which, what] of [
  ["legacy:Events", "mdb-export Events (legacy)"],
  ["legacy:EALInfo", "mdb-export EALInfo (legacy)"],
  ["csv:EALInfo", "mdb-export EALInfo (csv)"],
  ["csv:Events", "mdb-export Events (csv)"],
]) {
  test(`convert export failure (${which}): exit 1, every previous output kept`, () => {
    const dir = withMdb();
    seed(dir, CONV_OUT);
    const r = runConv(dir, { STUB_EXPORT_FAIL: which });
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes(`phil_ct: ${what} failed; previous outputs kept`), r.stderr);
    untouched(dir, CONV_OUT);
  });
}

for (const [env, msg] of [
  [{ STUB_TABLES_FAIL: "1" }, "mdb-tables failed"],
  [{ STUB_SORT_FAIL: "events" }, "Events legacy sort failed"],
  [{ STUB_SORT_FAIL: "eal" }, "EALInfo legacy sort failed"],
  [{ STUB_TR_FAIL: "csv" }, "tr EALInfo.csv failed"],
  [{ STUB_SED_FAIL: "split" }, "mdb-tables (split) failed"],
  [{ STUB_SED_FAIL: "names" }, "mdb-tables (table names) failed"],
]) {
  test(`convert step failure ${JSON.stringify(env)}: exit 1, every previous output kept`, () => {
    const dir = withMdb();
    seed(dir, CONV_OUT);
    const r = runConv(dir, env);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes(`phil_ct: ${msg}`), r.stderr);
    untouched(dir, CONV_OUT);
  });
}

test("convert: a table missing by name skips only its .csv; legacy outputs still published", () => {
  const dir = withMdb();
  seed(dir, ["Events.csv"]);
  const r = runConv(dir, { STUB_TABLES: "EALInfo Evts " });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /phil_ct: table Events not in Logger\.mdb; Events\.csv not written/);
  assert.equal(read(dir, "Events.output"), EVENTS_OUTPUT_LEGACY);
  assert.equal(read(dir, "EALInfo.output"), EALINFO_OUTPUT_LEGACY);
  assert.equal(read(dir, "EALInfo.csv"), EAL_CSV);
  assert.equal(read(dir, "Events.csv"), "previous Events.csv\n");
});

test("convert: missing or empty Logger.mdb -> exit 1, outputs kept", () => {
  const missing = sysDir();
  seed(missing, CONV_OUT);
  let r = runConv(missing);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Logger\.mdb not found/);
  untouched(missing, CONV_OUT);
  const empty = withMdb("");
  seed(empty, CONV_OUT);
  r = runConv(empty);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /phil_ct: Logger\.mdb is empty; previous outputs kept/);
  untouched(empty, CONV_OUT);
});

test("convert publish failure part-way: exit 1, the message names exactly what was published", () => {
  const dir = withMdb();
  seed(dir, CONV_OUT);
  fs.rmSync(nodePath.join(dir, "EALInfo.csv"));
  fs.mkdirSync(nodePath.join(dir, "EALInfo.csv")); // mv -T cannot replace a directory
  const r = runConv(dir);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes("phil_ct: publish EALInfo.csv failed; outputs partly updated (already published: EALInfo.output Events.output)"), r.stderr);
  assert.equal(read(dir, "Events.output"), EVENTS_OUTPUT_LEGACY);
  assert.equal(read(dir, "Events.csv"), "previous Events.csv\n");
  assert.deepEqual(staging(dir), []);
});

test("convert with its lock held: exit 75, nothing changes; leftover staging removed next time", async () => {
  const dir = withMdb();
  seed(dir, CONV_OUT);
  fs.mkdirSync(nodePath.join(dir, ".convert.abc123"));
  const release = await holdLock(dir, ".convert.lock");
  try {
    const r = runConv(dir);
    assert.equal(r.status, 75);
    assert.match(r.stderr, /phil_ct: previous conversion of this system still running; skipped/);
    for (const f of CONV_OUT) assert.equal(read(dir, f), `previous ${f}\n`);
  } finally {
    await release();
  }
  assert.equal(runConv(dir).status, 0);
  assert.deepEqual(staging(dir), []);
});

test("convert under a restrictive umask: outputs are still 0644", () => {
  const dir = withMdb();
  const r = spawnSync("sh", ["-c", 'umask 077; exec "$0" "$@"', convW, dir], { env: childEnv(), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  for (const f of CONV_OUT) assert.equal(mode(dir, f), 0o644, f);
});

test("convert usage: no directory or '/' -> exit 2", () => {
  for (const d of [[], ["/"]]) {
    const r = spawnSync(convW, d, { env: childEnv(), encoding: "utf8" });
    assert.equal(r.status, 2);
  }
});

// ====== the runner: runHhmJob -> execHhmSystem -> exec_hhm_data_grab -> exec_hhm_postprocess ======
// cwd is a scratch dir (the runner writes to <cwd>/files/<sme>); the grab is reached as
// ./read/sh/Test/<wrapper>, the convert by absolute path; child env comes from process.env.
const runnerCwd = nodePath.join(tmp, "runner");
fs.mkdirSync(nodePath.join(runnerCwd, "files"), { recursive: true });
fs.mkdirSync(nodePath.join(runnerCwd, "read/sh/Test"), { recursive: true });
fs.copyFileSync(grabW, nodePath.join(runnerCwd, "read/sh/Test/grab.sh"));
fs.chmodSync(nodePath.join(runnerCwd, "read/sh/Test/grab.sh"), 0o755);
const CONFIG = {
  jobName: "philips_ct",
  logLabel: "get_philips_ct_data",
  shellSubdir: "Test",
  argsBuilder: () => [...FAKE],
  postProcessScript: convW,
};
const runSystem = async (sme, env = {}) => {
  for (const k of Object.keys(queued)) queued[k].length = 0;
  const run_log = { run_id: "t", log_events: [], timers: new Map() };
  const was = process.cwd();
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const log = console.log;
  console.log = () => {};
  process.chdir(runnerCwd);
  try {
    await runHhmJob(run_log, "2026-12-22T00:00:00Z", CONFIG, [{ id: sme, host_ip: FAKE[0], acquisition_script: "grab.sh" }]);
    return { run_log, dir: nodePath.join(runnerCwd, "files", sme) };
  } finally {
    process.chdir(was);
    console.log = log;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};
const postprocessErrors = (run_log) =>
  run_log.log_events.filter((e) => JSON.stringify(e).includes("postprocess_fail")).length;

test("runner success: successful acquisition, then the convert publishes legacy + csv exports", async () => {
  const { dir } = await runSystem("SME09001");
  assert.equal(queued.online.length, 1);
  assert.equal(queued.online[0].successful_acquisition, true);
  assert.equal(read(dir, "Events.output"), EVENTS_OUTPUT_LEGACY);
  assert.equal(read(dir, "Events.csv"), EVENTS_CSV);
  assert.equal(read(dir, "EALInfo.csv"), EAL_CSV);
});

test("runner connection failure: retry (redis) queue as before, no conversion", async () => {
  const { dir } = await runSystem("SME09002", { STUB_MODE: "timeout" });
  assert.deepEqual(queued.redis, ["SME09002"]);
  assert.equal(queued.online.length, 0);
  assert.ok(!exists(dir, "Events.csv"));
});

test("runner lock held: never a successful acquisition, no conversion", async () => {
  const release = await holdLock(nodePath.join(runnerCwd, "files", "SME09003"));
  let out;
  try {
    out = await runSystem("SME09003");
  } finally {
    await release();
  }
  assert.ok(queued.online.every((r) => r.successful_acquisition === false));
  assert.ok(!exists(out.dir, "Events.csv"));
});

test("runner empty download: never a successful acquisition, no conversion", async () => {
  const { dir } = await runSystem("SME09004", { STUB_MODE: "empty" });
  assert.ok(queued.online.every((r) => r.successful_acquisition === false));
  assert.equal(queued.redis.length, 0);
  assert.ok(!exists(dir, "Events.csv"));
});

test("runner convert failure: acquisition stays successful (S7), postprocess_fail logged, outputs kept", async () => {
  const sme = "SME09005";
  seed(nodePath.join(runnerCwd, "files", sme), CONV_OUT);
  const { run_log, dir } = await runSystem(sme, { STUB_EXPORT_FAIL: "csv:Events" });
  assert.equal(queued.online.length, 1);
  assert.equal(queued.online[0].successful_acquisition, true);
  assert.equal(read(dir, "Logger.mdb"), "synthetic mdb\n");
  assert.equal(postprocessErrors(run_log), 1);
  for (const f of CONV_OUT) assert.equal(read(dir, f), `previous ${f}\n`);
});
