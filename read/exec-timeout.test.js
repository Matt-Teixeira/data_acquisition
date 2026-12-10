// read/exec-timeout.test.js — timeout attribution on the exec CATCH paths.
// Pins three things:
//   1. a timed-out child is LOGGED as a timeout (err_msg + note.message lead
//      with "TIMED OUT (...)"), naming the limit that fired;
//   2. in-app classification of raw child output gives exactly the result it
//      gave before the hanging_exec regex entry existed, and queue routing
//      (online vs ip:queue) is unchanged;
//   3. a timed-out pull is NEVER queued as a successful acquisition, even when
//      its output also holds a file-level partial (util/tools/catch_queue_record).
// No database, no Redis: those modules are stubbed below.
// Run from the repo root:  node --test read/exec-timeout.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");

// --- stubs, installed BEFORE anything requires them --------------------------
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
  add_system_reset_totalizer: async (_j, _r, rec) =>
    void queued.totalizer.push(rec.id),
});

const {
  extractConnectionError,
  connection_regexes,
} = require("../util/tools/connection_regex");
const { timeoutShape, prefixErrorWith } = require("../util/log_shapes");
const { catchQueueRecord } = require("../util/tools/catch_queue_record");
const exec_hhm_data_grab = require("./exec-hhm_data_grab");
const exec_list_dirs = require("./exec-list_dirs");
const exec_phil_cv_data_grab = require("./exec-phil_cv_data_grab");
const exec_remote_rsync = require("./exec-remote_rsync");
const execRsync = require("../jobs/mmb/read/exec-rsync");

const reset = () => {
  queued.online.length = 0;
  queued.redis.length = 0;
  queued.totalizer.length = 0;
};
const tmpDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), "exectest-"));
const writeScript = (dir, name, body) => {
  const p = nodePath.join(dir, name);
  fs.writeFileSync(p, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return p;
};
const newRunLog = () => ({ run_id: "t", log_events: [], timers: new Map() });

// Child output seen in production, incl. SME21855 2026-12-08 (mget, then hang).
const CHILD_OUTPUTS = [
  "mget: Access failed: No such file (/usr/g/service/state/TubeSpits.csv)",
  "cd: Fatal error: max-retries exceeded",
  "ssh: connect to host 10.1.1.1 port 22: Connection timed out",
  "Permission denied (publickey,password).",
  "rsync error: some files/attrs were not transferred (code 23)",
  "rsync error: timeout in data send/receive (code 30)",
  "mirror: Logging.zip: open failed",
  "something no rule knows about",
  "",
];

// --- 1. the regex entry -------------------------------------------------------

test("hanging_exec entry is first and matches only the app-written prefix", () => {
  assert.equal(connection_regexes[0].error_category, "hanging_exec");
  const err_msg =
    "TIMED OUT (exit 124, inner `timeout 240` in ge_ct_22_1.sh): Command failed: " +
    "timeout 840s ./read/sh/GE/ge_ct_22_1.sh\nmget: Access failed: No such file";
  assert.equal(
    extractConnectionError(err_msg, connection_regexes).error_category,
    "hanging_exec"
  );
  assert.equal(
    extractConnectionError(
      "TIMED OUT (SIGKILL, node execFile backstop 120000ms): x",
      connection_regexes
    ).error_category,
    "hanging_exec"
  );
});

test("routing unchanged: raw child output classifies exactly as before the new entry", () => {
  // the table as it was: without the app-written entries (hanging_exec, slow_pull)
  const before = connection_regexes.filter(
    (e) => !["hanging_exec", "slow_pull"].includes(e.error_category)
  );
  assert.equal(before.length, connection_regexes.length - 2);
  for (const text of CHILD_OUTPUTS) {
    assert.equal(
      extractConnectionError(text, connection_regexes),
      extractConnectionError(text, before),
      `classification changed for: ${JSON.stringify(text)}`
    );
  }
  assert.equal(
    extractConnectionError(CHILD_OUTPUTS[0], connection_regexes).error_category,
    "file_missing_partial"
  );
});

// --- 2. the helpers -----------------------------------------------------------

test("timeoutShape: null unless exit 124 or SIGKILL", () => {
  assert.equal(timeoutShape({ code: 1 }, { shell_s: 90 }), null);
  assert.equal(timeoutShape(null), null);
});

test("timeoutShape: names the limit that fired", () => {
  const ge = nodePath.join(__dirname, "sh/GE/ge_ct_22_1.sh");
  const inner = timeoutShape({ code: 124 }, { elapsed_ms: 241_000, shell_s: 840, exec_ms: 870_000, script_path: ge });
  assert.equal(inner.timeout_limit, "inner `timeout 240` in ge_ct_22_1.sh");
  assert.equal(inner.message, "TIMED OUT (exit 124, inner `timeout 240` in ge_ct_22_1.sh)");
  assert.equal(inner.elapsed_s, 241);
  assert.equal(inner.timed_out, true);

  const outer = timeoutShape({ code: 124 }, { elapsed_ms: 840_100, shell_s: 840, exec_ms: 870_000, script_path: ge });
  assert.equal(outer.timeout_limit, "outer timeout 840s");

  const killed = timeoutShape({ killed: true, code: null }, { elapsed_ms: 870_000, shell_s: 840, exec_ms: 870_000 });
  assert.equal(killed.message, "TIMED OUT (SIGKILL, node execFile backstop 870000ms)");
});

test("prefixErrorWith: leads stack/message with the text, keeps code, never mutates", () => {
  const err = Object.assign(new Error("Command failed: x"), { code: 124, killed: false });
  const out = prefixErrorWith(err, "TIMED OUT (exit 124, outer timeout 90s)");
  assert.match(out.stack, /^TIMED OUT \(exit 124, outer timeout 90s\): Error: Command failed: x/);
  assert.match(out.message, /^TIMED OUT .*: Command failed: x$/);
  assert.equal(out.code, 124);
  assert.equal(err.message, "Command failed: x");
});

// --- 3. end to end through the wrappers (real child processes) ------------------

// SME21855's shape: an mget "No such file" on stderr, then an inner `timeout`
// kills the hung transfer -> the script exits 124 well before the outer limit.
const HUNG_PULL =
  'echo "mget: Access failed: No such file (/usr/g/service/state/TubeSpits.csv)" >&2\n' +
  "timeout 1 sleep 10";

test("exec_hhm_data_grab: inner timeout is logged as a timeout and never queued as a success", async () => {
  reset();
  const dir = tmpDir();
  const script = writeScript(dir, "ge_fake.sh", HUNG_PULL);
  const run_log = newRunLog();
  const system = { id: "SMETEST1" };
  const r = await exec_hhm_data_grab("job", run_log, "SMETEST1", script, system,
    ["10.0.0.1", "user", "pw"], "2026-12-09 00:00:00", false, 30);

  assert.equal(r, false);
  // Routing as before (extraction match -> online queue, not ip:queue), but the
  // record is the timeout, not the "No such file" partial (SME21855 2026-12-09).
  assert.equal(queued.redis.length, 0);
  assert.equal(queued.online.length, 1);
  assert.equal(queued.online[0].successful_acquisition, false);
  assert.equal(queued.online[0].error_category, "hanging_exec");
  assert.equal(queued.online[0].connection_error, "TIMED OUT (exit 124, inner `timeout 1` in ge_fake.sh)");
  assert.equal(queued.online[0].conn_err, false); // box answered: not offline
  assert.equal(queued.online[0].host_intervention, false);
  assert.equal(queued.online[0].phase, "grab");

  const ev = run_log.log_events.find((e) => e.type === "ERROR");
  assert.ok(ev, "an error event was logged");
  assert.match(ev.err_msg, /^TIMED OUT \(exit 124, inner `timeout 1` in ge_fake\.sh\): /);
  assert.equal(ev.note.timed_out, true);
  assert.equal(ev.note.message, "TIMED OUT (exit 124, inner `timeout 1` in ge_fake.sh)");
  assert.equal(ev.note.system_id, "SMETEST1");
  assert.match(ev.note.stderr, /No such file/); // stderr kept
  assert.equal(
    extractConnectionError(ev.err_msg, connection_regexes).error_category,
    "hanging_exec"
  );
});

test("exec_hhm_data_grab: a non-timeout failure is logged exactly as before", async () => {
  reset();
  const dir = tmpDir();
  const script = writeScript(dir, "ge_fake.sh",
    'echo "mget: Access failed: No such file (x)" >&2\nexit 1');
  const run_log = newRunLog();
  await exec_hhm_data_grab("job", run_log, "SMETEST1", script, { id: "SMETEST1" },
    ["10.0.0.1", "user", "pw"], "2026-12-09 00:00:00", false, 30);
  const ev = run_log.log_events.find((e) => e.type === "ERROR");
  assert.doesNotMatch(ev.err_msg, /TIMED OUT/);
  assert.equal(ev.note.timed_out, undefined);
  assert.equal(ev.note.message, undefined);
  assert.equal(queued.online[0].error_category, "file_missing_partial");
  assert.equal(queued.online[0].successful_acquisition, true); // partial pull, unchanged
  assert.equal(queued.online[0].conn_err, false);
});

test("exec_list_dirs: a plain timeout now leaves a breadcrumb; routing as before", async () => {
  reset();
  const dir = tmpDir();
  const script = writeScript(dir, "list_fake.sh", "timeout 1 sleep 10");
  const run_log = newRunLog();
  const r = await exec_list_dirs("job", run_log, "SMETEST1", script, { id: "SMETEST1" },
    ["10.0.0.1", "user", "pw"], "2026-12-09 00:00:00", false);
  assert.equal(r, false);
  // Routing unchanged: not ip_reset -> redis ip queue + totalizer.
  assert.deepEqual(queued.redis, ["SMETEST1"]);
  assert.deepEqual(queued.totalizer, ["SMETEST1"]);
  assert.equal(queued.online.length, 0);
  const ev = run_log.log_events.find((e) => e.type === "WARN" && e.note?.error_category === "hanging_exec");
  assert.ok(ev, "timeout breadcrumb logged");
  assert.equal(ev.note.message, "TIMED OUT (exit 124, inner `timeout 1` in list_fake.sh)");
  assert.equal(ev.note.system_id, "SMETEST1");
});

test("exec_list_dirs: stderr connection WARN carries the cause in note.message", async () => {
  reset();
  const dir = tmpDir();
  const script = writeScript(dir, "list_fake.sh",
    'echo "cd: Fatal error: max-retries exceeded" >&2\nexit 0');
  const run_log = newRunLog();
  await exec_list_dirs("job", run_log, "SMETEST1", script, { id: "SMETEST1" },
    ["10.0.0.1", "user", "pw"], "2026-12-09 00:00:00", false);
  const ev = run_log.log_events.find((e) => e.type === "WARN" && e.func === "exec_list_dirs");
  assert.equal(ev.note.message, "max-retries exceeded");
  assert.equal(ev.note.error_category, "max_retries");
  assert.match(ev.note.stderr, /max-retries exceeded/); // stderr kept
  assert.deepEqual(queued.redis, ["SMETEST1"]); // routing unchanged
});

// --- 4. the queue-record rule -------------------------------------------------

const entry = (category) =>
  connection_regexes.find((e) => e.error_category === category);
const TIMEOUT = { timed_out: true, message: "TIMED OUT (exit 124, outer timeout 90s)" };

test("catchQueueRecord: no timeout -> the matched entry's values, unchanged", () => {
  for (const e of connection_regexes) {
    assert.deepEqual(catchQueueRecord(e, null), {
      successful_acquisition: e.successful_acquisition,
      host_intervention: e.manual_intervention,
      connection_error: e.message,
      conn_err: e.connection_error,
      error_category: e.error_category,
    });
  }
});

test("catchQueueRecord: a timeout is never a successful acquisition, for ANY entry", () => {
  for (const e of connection_regexes) {
    assert.equal(catchQueueRecord(e, TIMEOUT).successful_acquisition, false, e.error_category);
  }
});

test("catchQueueRecord: timeout replaces a file-level partial, keeps host_intervention", () => {
  assert.deepEqual(catchQueueRecord(entry("file_missing_partial"), TIMEOUT), {
    successful_acquisition: false,
    host_intervention: false,
    connection_error: TIMEOUT.message,
    conn_err: false,
    error_category: "hanging_exec",
  });
  const perm = catchQueueRecord(entry("permission_denied_partial"), TIMEOUT);
  assert.equal(perm.error_category, "hanging_exec");
  assert.equal(perm.host_intervention, true);
});

test("catchQueueRecord: timeout keeps a host-key / credentials match's own category", () => {
  for (const cat of ["host_key_unknown", "host_key_changed", "key_exchange", "credentials"]) {
    const r = catchQueueRecord(entry(cat), TIMEOUT);
    assert.equal(r.error_category, cat);
    assert.equal(r.host_intervention, true);
    assert.equal(r.successful_acquisition, false);
  }
});

test("catchQueueRecord: conn_err override (MMB's isAccessFailure rule)", () => {
  assert.equal(catchQueueRecord(entry("credentials"), null, { conn_err: true }).conn_err, true);
  assert.equal(catchQueueRecord(entry("credentials"), null).conn_err, false);
  assert.equal(catchQueueRecord(entry("rsync_source_missing"), TIMEOUT, { conn_err: false }).conn_err, false);
});

test("catchQueueRecord: timeout keeps a connection match's own category", () => {
  const r = catchQueueRecord(entry("max_retries"), TIMEOUT);
  assert.equal(r.error_category, "max_retries");
  assert.equal(r.conn_err, true);
  assert.equal(r.successful_acquisition, false);
});

test("exec_phil_cv_data_grab: hung transfer after a partial is not queued as a success", async () => {
  reset();
  const dir = tmpDir();
  const script = writeScript(dir, "phil_cv_fake.sh",
    'echo "mirror: Logging.zip: open failed" >&2\ntimeout 1 sleep 10');
  const run_log = newRunLog();
  const r = await exec_phil_cv_data_grab("job", run_log, "SMETEST1", script, { id: "SMETEST1" },
    ["10.0.0.1", "user", "pw"], "logs", "2026-12-09 00:00:00", false);
  assert.equal(r, false);
  assert.equal(queued.redis.length, 0);
  assert.equal(queued.online.length, 1);
  assert.equal(queued.online[0].successful_acquisition, false);
  assert.equal(queued.online[0].error_category, "hanging_exec");
  const ev = run_log.log_events.find((e) => e.type === "ERROR");
  assert.match(ev.err_msg, /^TIMED OUT \(exit 124, inner `timeout 1` in phil_cv_fake\.sh\): /);
});

// --- 5. MMB wrappers (alert.offline_mmb_conn) -----------------------------------

const MISSING_THEN_HANG =
  'echo "rsync: [sender] link_stat \\"/home/avante/x\\" failed: No such file or directory (2)" >&2\n' +
  "timeout 1 sleep 10";

test("exec_remote_rsync (Philips MRI): hung after a file-level error -> hanging_exec, not a success", async () => {
  reset();
  const script = writeScript(tmpDir(), "rsync_fake.sh", MISSING_THEN_HANG);
  const run_log = newRunLog();
  const r = await exec_remote_rsync("job", run_log, "SMETEST1", script,
    ["user", "10.0.0.1", "/tmp/x"], "2026-12-09 00:00:00");
  assert.equal(r, null);
  assert.equal(queued.redis.length, 0);
  assert.equal(queued.online.length, 1);
  assert.deepEqual(
    { ...queued.online[0] },
    {
      id: "SMETEST1",
      capture_datetime: "2026-12-09 00:00:00",
      data_source: "mmb",
      successful_acquisition: false,
      host_intervention: false,
      connection_error: "TIMED OUT (exit 124, inner `timeout 1` in rsync_fake.sh)",
      conn_err: false,
      error_category: "hanging_exec",
      phase: "remote_rsync",
    }
  );
  const ev = run_log.log_events.find((e) => e.type === "ERROR");
  assert.match(ev.err_msg, /^TIMED OUT \(exit 124, inner `timeout 1` in rsync_fake\.sh\): /);
  assert.equal(ev.note.timed_out, true);
  assert.equal(ev.note.system_id, "SMETEST1"); // original note fields kept
});

test("exec_remote_rsync: hung on a host-key prompt keeps host_key_unknown (offline for MMB)", async () => {
  reset();
  const script = writeScript(tmpDir(), "rsync_fake.sh",
    "echo \"The authenticity of host '10.0.0.1' can't be established.\" >&2\ntimeout 1 sleep 10");
  await exec_remote_rsync("job", newRunLog(), "SMETEST1", script,
    ["user", "10.0.0.1", "/tmp/x"], "2026-12-09 00:00:00");
  assert.equal(queued.online[0].error_category, "host_key_unknown");
  assert.equal(queued.online[0].conn_err, true); // isAccessFailure, as before
  assert.equal(queued.online[0].successful_acquisition, false);
  assert.equal(queued.online[0].host_intervention, true);
});

test("exec_remote_rsync: no timeout -> record exactly as before (rsync_partial is a success)", async () => {
  reset();
  const script = writeScript(tmpDir(), "rsync_fake.sh",
    'echo "rsync error: some files/attrs were not transferred (see previous errors) (code 23)" >&2\nexit 23');
  const run_log = newRunLog();
  await exec_remote_rsync("job", run_log, "SMETEST1", script,
    ["user", "10.0.0.1", "/tmp/x"], "2026-12-09 00:00:00");
  assert.equal(queued.online[0].error_category, "rsync_partial");
  assert.equal(queued.online[0].successful_acquisition, true);
  assert.equal(queued.online[0].conn_err, false);
  const ev = run_log.log_events.find((e) => e.type === "ERROR");
  assert.doesNotMatch(ev.err_msg, /TIMED OUT/);
  assert.equal(ev.note.timed_out, undefined);
});

test("execRsync (MMB): exit 124 after a file-level error -> hanging_exec, not a success", async () => {
  reset();
  const script = writeScript(tmpDir(), "rsync_mmb_fake.sh", MISSING_THEN_HANG);
  const run_log = newRunLog();
  const r = await execRsync(run_log, "job", "SMETEST1", script,
    ["SMETEST1", "v2.log", "/tmp/x.log", "10.0.0.1", "user"], "2026-12-09 00:00:00", false);
  assert.equal(r, null);
  assert.equal(queued.redis.length, 0);
  assert.equal(queued.online[0].successful_acquisition, false);
  assert.equal(queued.online[0].error_category, "hanging_exec");
  assert.equal(queued.online[0].conn_err, false);
  assert.equal(queued.online[0].phase, "remote_rsync");
  const ev = run_log.log_events.find((e) => e.type === "ERROR");
  assert.match(ev.err_msg, /^TIMED OUT \(exit 124, inner `timeout 1` in rsync_mmb_fake\.sh\): /);
  assert.equal(ev.note.sme, "SMETEST1");
});

test("execRsync (MMB): credentials failure, no timeout -> unchanged (offline, manual)", async () => {
  reset();
  const script = writeScript(tmpDir(), "rsync_mmb_fake.sh",
    'echo "user@10.0.0.1: Permission denied (publickey,password)." >&2\nexit 255');
  await execRsync(newRunLog(), "job", "SMETEST1", script,
    ["SMETEST1", "v2.log", "/tmp/x.log", "10.0.0.1", "user"], "2026-12-09 00:00:00", false);
  assert.equal(queued.online[0].error_category, "credentials");
  assert.equal(queued.online[0].conn_err, true);
  assert.equal(queued.online[0].successful_acquisition, false);
});

// --- 4. MMB/demo hang backstop (outer coreutils `timeout` in execRsync) -------
// rsync_mmb.sh has no overall limit of its own; execRsync wraps it. A silent
// hang (ssh stuck before auth, a trickling transfer) must end at the outer
// limit, kill the whole child tree, and take the same route as HHM: first
// attempt -> ip:queue retry, retry -> online:queue failed as hanging_exec.

const withMmbShellTimeout = async (s, fn) => {
  const prev = process.env.MMB_RSYNC_SHELL_TIMEOUT_S;
  process.env.MMB_RSYNC_SHELL_TIMEOUT_S = String(s);
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.MMB_RSYNC_SHELL_TIMEOUT_S;
    else process.env.MMB_RSYNC_SHELL_TIMEOUT_S = prev;
  }
};
const MMB_ARGS = ["SMETEST1", "v2.log", "/tmp/x.log", "10.0.0.1", "user"];

test("execRsync (MMB): silent hang hits the outer limit, kills the tree, retries via ip:queue", async () => {
  reset();
  const script = writeScript(tmpDir(), "rsync_mmb_fake.sh", "sleep 30");
  const run_log = newRunLog();
  const started = Date.now();
  const r = await withMmbShellTimeout(1, () =>
    execRsync(run_log, "job", "SMETEST1", script, MMB_ARGS, "2026-12-09 00:00:00", false));
  assert.ok(Date.now() - started < 10_000, "grandchild sleep must die with the wrapper");
  assert.equal(r, null);
  assert.deepEqual(queued.redis, ["SMETEST1"]);
  assert.deepEqual(queued.totalizer, ["SMETEST1"]);
  assert.equal(queued.online.length, 0);
  const ev = run_log.log_events.find((e) => e.type === "ERROR");
  assert.match(ev.err_msg, /^TIMED OUT \(exit 124, outer timeout 1s\): /);
  assert.equal(ev.note.timed_out, true);
  assert.equal(ev.note.timeout_limit, "outer timeout 1s");
  assert.equal(ev.note.sme, "SMETEST1");
});

test("execRsync (MMB): silent hang on the ip_reset retry -> failed, hanging_exec", async () => {
  reset();
  const script = writeScript(tmpDir(), "rsync_mmb_fake.sh", "sleep 30");
  await withMmbShellTimeout(1, () =>
    execRsync(newRunLog(), "job", "SMETEST1", script, MMB_ARGS, "2026-12-09 00:00:00", false, true));
  assert.equal(queued.redis.length, 0);
  assert.equal(queued.online.length, 1);
  assert.equal(queued.online[0].successful_acquisition, false);
  assert.equal(queued.online[0].error_category, "hanging_exec");
  assert.equal(queued.online[0].conn_err, true);
});

test("execRsync (MMB): outer limit after a missing file -> hanging_exec, never a success", async () => {
  reset();
  const script = writeScript(tmpDir(), "rsync_mmb_fake.sh",
    'echo "rsync: [sender] link_stat \\"/home/avante/x\\" failed: No such file or directory (2)" >&2\nsleep 30');
  const run_log = newRunLog();
  await withMmbShellTimeout(1, () =>
    execRsync(run_log, "job", "SMETEST1", script, MMB_ARGS, "2026-12-09 00:00:00", false));
  assert.equal(queued.online[0].successful_acquisition, false);
  assert.equal(queued.online[0].error_category, "hanging_exec");
  assert.match(queued.online[0].connection_error, /^TIMED OUT \(exit 124, outer timeout 1s\)$/);
});

test("execRsync (MMB): a normal pull still returns the file size under the wrapper", async () => {
  reset();
  const script = writeScript(tmpDir(), "rsync_mmb_fake.sh", 'printf "%s" 4242');
  const r = await execRsync(newRunLog(), "job", "SMETEST1", script, MMB_ARGS, "2026-12-09 00:00:00", false);
  assert.equal(r, 4242);
  assert.equal(queued.online[0].successful_acquisition, true);
  assert.equal(queued.online[0].error_category, null);
});
