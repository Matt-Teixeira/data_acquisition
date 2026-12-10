// read/slow-pull.test.js — the slow-pull early warning (util/log_shapes.js
// slowPullShape / pullLimit, util/slow_pull.js, the exec wrappers' hooks).
// Pins: the threshold maths and its env override; which limit is "effective"
// when several apply; a message free of per-run numbers; the classifier entry;
// and that the warning is a log event ONLY (queue record and return value are
// exactly what a fast pull produces).
// No database, no Redis: those modules are stubbed below.
// Run from the repo root:  node --test read/slow-pull.test.js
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
  update_last_dir_date: async () => {},
});

const {
  pullLimit,
  pullBudget,
  slowPullShape,
  slowPullWarnPct,
  SLOW_PULL_PREFIX,
} = require("../util/log_shapes");
const {
  extractConnectionError,
  isAccessFailure,
  connection_regexes,
} = require("../util/tools/connection_regex");
const exec_hhm_data_grab = require("./exec-hhm_data_grab");
const execRsync = require("../jobs/mmb/read/exec-rsync");
const exec_list_dirs = require("./exec-list_dirs");
const exec_phil_cv_data_grab = require("./exec-phil_cv_data_grab");
const exec_remote_rsync = require("./exec-remote_rsync");

const reset = () => {
  queued.online.length = 0;
  queued.redis.length = 0;
  queued.totalizer.length = 0;
};
const tmpDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), "slowtest-"));
const writeScript = (dir, name, body) => {
  const p = nodePath.join(dir, name);
  fs.writeFileSync(p, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return p;
};
const newRunLog = () => ({ run_id: "t", log_events: [], timers: new Map() });
const withEnv = async (key, value, fn) => {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
};
const GE_CT = nodePath.join(__dirname, "sh/GE/ge_ct_22_1.sh"); // one `timeout 240`
const HHM_LIMITS = { shell_s: 840, exec_ms: 870_000, script_path: GE_CT };
const slowEvents = (run_log) =>
  run_log.log_events.filter((e) => e.type === "WARN" && e.note?.slow_pull);

// --- 1. threshold maths -------------------------------------------------------

test("threshold: 74% of the limit does not warn, 75% does (limit = inner `timeout 240`)", () => {
  const at = (s) => slowPullShape({ elapsed_ms: s * 1000, ...HHM_LIMITS }, 75);
  assert.equal(at(177.6), null); // 74%
  assert.equal(at(179.999), null); // 74.99%: floored pct would read 74
  const w = at(180); // exactly 75%
  assert.ok(w);
  assert.equal(w.pct, 75);
  assert.equal(w.limit_s, 240);
  assert.equal(w.warn_pct, 75);
  assert.equal(w.elapsed_s, 180);
  assert.equal(w.timeout_limit, "inner `timeout 240` in ge_ct_22_1.sh");
  assert.equal(pullBudget({ elapsed_ms: 179_999, ...HHM_LIMITS }).pct, 74);
});

test("threshold: SLOW_PULL_WARN_PCT overrides; values outside 1-99 or not numbers fall back to 75", () => {
  assert.equal(slowPullWarnPct(undefined), 75);
  assert.equal(slowPullWarnPct("50"), 50);
  assert.equal(slowPullWarnPct("1"), 1);
  assert.equal(slowPullWarnPct("99"), 99);
  assert.equal(slowPullWarnPct("62.5"), 62.5);
  for (const bad of ["0", "100", "-5", "abc", "", "  ", "NaN", "Infinity", "99.5"]) {
    assert.equal(slowPullWarnPct(bad), 75, JSON.stringify(bad));
  }
});

test("threshold: the env value is read per call and used by slowPullShape's default", async () => {
  const shape = () => slowPullShape({ elapsed_ms: 130_000, ...HHM_LIMITS }); // 54%
  await withEnv("SLOW_PULL_WARN_PCT", undefined, () => assert.equal(shape(), null));
  await withEnv("SLOW_PULL_WARN_PCT", "50", () => {
    const w = shape();
    assert.ok(w);
    assert.equal(w.warn_pct, 50);
    assert.equal(w.message, "SLOW PULL (over 50% of limit, inner `timeout 240` in ge_ct_22_1.sh)");
  });
  await withEnv("SLOW_PULL_WARN_PCT", "250", () => assert.equal(shape(), null)); // -> 75
});

// --- 2. which limit is effective ------------------------------------------------

test("effective limit: the smallest that applies, named as timeoutShape names it", () => {
  const dir = tmpDir();
  const one = (body) => writeScript(dir, `s${Math.random().toString(36).slice(2)}.sh`, body);

  // inner 240 < outer 840 < backstop 870
  assert.deepEqual(pullLimit(HHM_LIMITS),
    { limit_s: 240, timeout_limit: "inner `timeout 240` in ge_ct_22_1.sh" });
  // inner 900 > outer 840 -> outer
  const big = one("timeout 900 lftp -c 'x'");
  assert.equal(pullLimit({ shell_s: 840, exec_ms: 870_000, script_path: big }).timeout_limit,
    "outer timeout 840s");
  // backstop below the outer (misconfiguration) -> backstop
  assert.deepEqual(pullLimit({ shell_s: 90, exec_ms: 60_000, script_path: big }),
    { limit_s: 60, timeout_limit: "node execFile backstop 60000ms" });
  // tie inner 240 == outer 240 -> inner (fires first, names the script)
  assert.match(pullLimit({ shell_s: 240, exec_ms: 270_000, script_path: GE_CT }).timeout_limit,
    /^inner /);
  // several `timeout` commands, or one inside a loop, bound each call, not the pull
  const two = one("timeout 240 ssh a\ntimeout 240 ssh b");
  const loop = one("for f in a b; do\n  timeout 60 scp $f x\ndone");
  for (const p of [two, loop]) {
    assert.equal(pullLimit({ shell_s: 840, exec_ms: 870_000, script_path: p }).timeout_limit,
      "outer timeout 840s");
  }
  // not commands: expect's `set timeout`, lftp's `net:timeout`, "for" inside a string
  const expect = one('set timeout 45\nspawn timeout 240 bash -c "x"\nputs "waiting for ssh"');
  assert.equal(pullLimit({ shell_s: 840, exec_ms: 870_000, script_path: expect }).limit_s, 240);
  // no script / unreadable script -> outer
  assert.equal(pullLimit({ shell_s: 300, exec_ms: 330_000 }).timeout_limit, "outer timeout 300s");
  assert.equal(pullLimit({ shell_s: 300, script_path: "/nonexistent.sh" }).limit_s, 300);
  assert.equal(pullLimit({}), null);
  assert.equal(slowPullShape({ elapsed_ms: 1e9 }), null);
});

// --- 3. message stability + classifier ------------------------------------------

test("message: identical for every elapsed value over the threshold (stable fingerprint)", () => {
  const msgs = new Set(
    [180, 200.5, 233, 239.9].map(
      (s) => slowPullShape({ elapsed_ms: s * 1000, ...HHM_LIMITS }, 75).message
    )
  );
  assert.deepEqual([...msgs],
    ["SLOW PULL (over 75% of limit, inner `timeout 240` in ge_ct_22_1.sh)"]);
  assert.ok([...msgs][0].startsWith(`${SLOW_PULL_PREFIX} (`));
});

test("classifier: slow_pull matches the message; data acquired, not an access failure", () => {
  for (const s of [
    slowPullShape({ elapsed_ms: 200_000, ...HHM_LIMITS }, 75),
    slowPullShape({ elapsed_ms: 290_000, shell_s: 300, exec_ms: 330_000 }, 62.5),
    slowPullShape({ elapsed_ms: 800_000, shell_s: 840, exec_ms: 870_000 }, 75),
  ]) {
    const e = extractConnectionError(s.message, connection_regexes);
    assert.equal(e.error_category, "slow_pull", s.message);
    assert.equal(e.successful_acquisition, true);
    assert.equal(e.manual_intervention, false);
    assert.equal(e.connection_error, false);
    assert.equal(e.extraction_error, false);
    assert.equal(e.error_type, "connection");
    assert.equal(isAccessFailure(e), false); // offline_alert never marks it offline
  }
  assert.equal(connection_regexes[0].error_category, "hanging_exec");
  assert.equal(connection_regexes[1].error_category, "slow_pull");
  // anchored: equipment output that merely mentions it does not match
  assert.notEqual(
    extractConnectionError("note: SLOW PULL (over 75% of limit, x)", connection_regexes)
      ?.error_category,
    "slow_pull"
  );
});

// --- 4. end to end: a log event only, outcome unchanged ----------------------------

// The script's one `timeout 2` is the effective limit (outer 30 s, backstop 60 s).
const FAST = "timeout 2 true\necho done";
const SLOW = "timeout 2 sleep 1.7\necho done"; // ~85% of 2 s

const hhmRun = async (body) => {
  reset();
  const script = writeScript(tmpDir(), "ge_fake.sh", body);
  const run_log = newRunLog();
  const ret = await exec_hhm_data_grab("job", run_log, "SMETEST1", script,
    { id: "SMETEST1", data_source: "hhm" }, ["10.0.0.1", "user", "pw"],
    "2026-12-10 00:00:00", false, 30);
  return { ret, run_log, record: queued.online[0], redis: [...queued.redis] };
};

test("exec_hhm_data_grab: a slow success logs ONE slow-pull WARN; record and return value as for a fast pull", async () => {
  const fast = await hhmRun(FAST);
  const slow = await hhmRun(SLOW);
  assert.equal(slowEvents(fast.run_log).length, 0);
  const ev = slowEvents(slow.run_log);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].func, "exec_hhm_data_grab");
  assert.equal(ev[0].tag, "DETAILS");
  assert.equal(ev[0].err_msg, undefined);
  assert.equal(ev[0].note.system_id, "SMETEST1");
  assert.equal(ev[0].note.message, "SLOW PULL (over 75% of limit, inner `timeout 2` in ge_fake.sh)");
  assert.equal(ev[0].note.limit_s, 2);
  assert.ok(ev[0].note.pct >= 75 && ev[0].note.pct < 100, String(ev[0].note.pct));
  // outcome unchanged
  assert.deepEqual(slow.record, fast.record);
  assert.equal(slow.record.successful_acquisition, true);
  assert.equal(slow.record.error_category, null);
  assert.equal(slow.ret, fast.ret);
  assert.deepEqual(slow.redis, fast.redis);
  assert.equal(slow.run_log.log_events.filter((e) => e.type === "ERROR").length, 0);
  // per-pull duration DETAILS carries limit_s / pct for trends
  const dur = slow.run_log.log_events.find((e) => e.func === "exec.SMETEST1");
  assert.equal(dur.note.limit_s, 2);
  assert.equal(dur.note.timeout_limit, "inner `timeout 2` in ge_fake.sh");
  assert.ok(dur.note.pct >= 75, String(dur.note.pct));
  const fastDur = fast.run_log.log_events.find((e) => e.func === "exec.SMETEST1");
  assert.ok(fastDur.note.pct < 75);
});

test("exec_hhm_data_grab: SLOW_PULL_WARN_PCT=99 silences the same slow pull", async () => {
  const r = await withEnv("SLOW_PULL_WARN_PCT", "99", () => hhmRun(SLOW));
  assert.equal(slowEvents(r.run_log).length, 0);
});

test("exec_hhm_data_grab: a slow NON-timeout failure does NOT warn (no false 'data acquired'); record unchanged", async () => {
  const body = (sleep) =>
    `timeout 2 sleep ${sleep}\necho "mget: Access failed: No such file (x)" >&2\nexit 1`;
  const fast = await hhmRun(body(0));
  const slow = await hhmRun(body(1.7));
  assert.equal(slowEvents(slow.run_log).length, 0);
  assert.deepEqual(slow.record, fast.record);
  assert.equal(slow.record.error_category, "file_missing_partial");
  // the failure is still logged, as before
  assert.ok(slow.run_log.log_events.some((e) => e.type === "ERROR" && e.func === "exec_hhm_data_grab"));
});

test("exec_hhm_data_grab: a TIMED-OUT pull logs the time-out, never a slow-pull WARN", async () => {
  const r = await hhmRun("timeout 1 sleep 5");
  assert.equal(slowEvents(r.run_log).length, 0);
  const t = r.run_log.log_events.filter((e) => e.note?.timed_out);
  assert.ok(t.length > 0, "the time-out itself is logged");
  assert.match(t[0].note.message, /^TIMED OUT \(exit 124, inner `timeout 1` in ge_fake\.sh\)/);
  assert.deepEqual(r.redis, ["SMETEST1"]); // first attempt: ip:queue retry, as before
});

test("execRsync (MMB/demo): a slow success warns with system_id; record and size unchanged", async () => {
  const run = async (sleep, pct) => {
    reset();
    const script = writeScript(tmpDir(), "rsync_mmb_fake.sh", `sleep ${sleep}\nprintf "%s" 4242`);
    const run_log = newRunLog();
    const size = await withEnv("MMB_RSYNC_SHELL_TIMEOUT_S", "2", () =>
      withEnv("SLOW_PULL_WARN_PCT", pct, () =>
        execRsync(run_log, "job", "SMETEST1", script,
          ["SMETEST1", "v2.log", "/tmp/x.log", "10.0.0.1", "user"], "2026-12-10 00:00:00", false)));
    return { size, run_log, record: queued.online[0] };
  };
  const fast = await run(0, undefined);
  const slow = await run(1.7, undefined);
  assert.equal(slowEvents(fast.run_log).length, 0);
  const ev = slowEvents(slow.run_log);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].func, "execRsync");
  assert.equal(ev[0].note.system_id, "SMETEST1");
  assert.equal(ev[0].note.message, "SLOW PULL (over 75% of limit, outer timeout 2s)");
  assert.equal(slow.size, 4242);
  assert.deepEqual(slow.record, fast.record);
});

// --- 5. success only, in EVERY wrapper ------------------------------------------------
// The classifier's slow_pull entry says successful_acquisition: true, so a
// near-limit pull warns only once its wrapper has judged it a success. Three
// shapes per wrapper, all at ~85% of an inner `timeout 2`:
//   ok    -- exit 0, clean output                       -> ONE slow-pull WARN
//   fail  -- exit 1 (the wrapper's catch path)          -> none
//   fail0 -- exit 0 but the output classifies as a failure (lftp list/grab
//            scripts and rsync can exit 0 on failure)   -> none
// Putting a logSlowPull call back on a catch path, or ahead of the exit-0
// failure checks, fails these.

const NEAR = "timeout 2 sleep 1.7"; // ~85% of the inner limit
const LFTP_FAIL = 'echo "cd: Fatal error: max-retries exceeded" >&2';
const RSYNC_FAIL = 'echo \'rsync: [sender] link_stat "/x" failed: No such file or directory (2)\' >&2';
const WRAPPERS = [
  {
    func: "exec_list_dirs", fail0: LFTP_FAIL, ok: "echo daily_2026_12_10",
    call: (run_log, script) => exec_list_dirs("job", run_log, "SMETEST1", script,
      { id: "SMETEST1" }, ["10.0.0.1", "user", "pw", "/x"], "2026-12-10 00:00:00", false),
  },
  {
    func: "exec_hhm_data_grab", fail0: LFTP_FAIL, ok: "echo done",
    call: (run_log, script) => exec_hhm_data_grab("job", run_log, "SMETEST1", script,
      { id: "SMETEST1", data_source: "hhm" }, ["10.0.0.1", "user", "pw"], "2026-12-10 00:00:00", false, 30),
  },
  {
    func: "exec_phil_cv_data_grab", fail0: LFTP_FAIL, ok: "echo done",
    call: (run_log, script) => exec_phil_cv_data_grab("job", run_log, "SMETEST1", script,
      { id: "SMETEST1" }, ["10.0.0.1", "user", "pw", "daily_2026_12_10"], "last_phil_cv_daily", "2026-12-10 00:00:00", false),
  },
  {
    func: "exec_remote_rsync", fail0: RSYNC_FAIL, ok: "echo done",
    call: (run_log, script) => exec_remote_rsync("job", run_log, "SMETEST1", script,
      ["pw", "10.0.0.1", "user", "/src", "/dst"], "2026-12-10 00:00:00", false),
  },
  {
    func: "execRsync", fail0: `${RSYNC_FAIL}\nprintf "%s" 4242`, ok: 'printf "%s" 4242',
    call: (run_log, script) => withEnv("MMB_RSYNC_SHELL_TIMEOUT_S", "30", () => execRsync(run_log, "job", "SMETEST1", script,
      ["SMETEST1", "v2.log", "/tmp/x.log", "10.0.0.1", "user"], "2026-12-10 00:00:00", false)),
  },
];

test("the exit-0 failure outputs used below classify as failures (not data acquired)", () => {
  for (const out of [LFTP_FAIL, RSYNC_FAIL]) {
    const text = out.replace(/^echo ['"]|['"] >&2$/g, "");
    const m = extractConnectionError(text, connection_regexes);
    assert.ok(m, text);
    assert.equal(m.successful_acquisition, false, text);
  }
});

for (const w of WRAPPERS) {
  test(`${w.func}: near-limit success warns; near-limit failure (exit 1 or exit-0 failure output) does not`, async () => {
    const run = async (shape, body) => {
      reset();
      const run_log = newRunLog();
      await w.call(run_log, writeScript(tmpDir(), `${w.func}_${shape}.sh`, `${NEAR}\n${body}`));
      return run_log;
    };
    const ok = slowEvents(await run("ok", w.ok));
    assert.equal(ok.length, 1, "near-limit success: one WARN");
    assert.equal(ok[0].func, w.func);
    assert.equal(ok[0].note.system_id, "SMETEST1");
    assert.match(ok[0].note.message, /^SLOW PULL \(over 75% of limit, inner `timeout 2` in /);
    assert.equal(slowEvents(await run("fail", "echo boom >&2\nexit 1")).length, 0, "exit 1 (catch path)");
    assert.equal(slowEvents(await run("fail0", w.fail0)).length, 0, "exit 0, failure output");
  });
}
