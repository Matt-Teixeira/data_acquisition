// read/exec-timeout.test.js — timeout attribution on the exec CATCH paths.
// Pins two things:
//   1. a timed-out child is LOGGED as a timeout (err_msg + note.message lead
//      with "TIMED OUT (...)"), naming the limit that fired;
//   2. ROUTING is unchanged: in-app classification of raw child output gives
//      exactly the result it gave before the hanging_exec regex entry existed,
//      and the online/redis queues receive the same records as before.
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
const exec_hhm_data_grab = require("./exec-hhm_data_grab");
const exec_list_dirs = require("./exec-list_dirs");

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
  const before = connection_regexes.slice(1); // the table as it was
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

test("exec_hhm_data_grab: inner timeout is logged as a timeout; routing as before", async () => {
  reset();
  const dir = tmpDir();
  const script = writeScript(dir, "ge_fake.sh", HUNG_PULL);
  const run_log = newRunLog();
  const system = { id: "SMETEST1" };
  const r = await exec_hhm_data_grab("job", run_log, "SMETEST1", script, system,
    ["10.0.0.1", "user", "pw"], "2026-12-09 00:00:00", false, 30);

  assert.equal(r, false);
  // Routing: same as before the change (extraction match -> online queue).
  assert.equal(queued.online.length, 1);
  assert.equal(queued.online[0].error_category, "file_missing_partial");
  assert.equal(queued.online[0].conn_err, false);
  assert.equal(queued.redis.length, 0);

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
