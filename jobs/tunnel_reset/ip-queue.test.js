// jobs/tunnel_reset/ip-queue.test.js — ip_reset, offline_alert and
// system_reset_totalizer remove only the queue entries they have taken (audit
// BUG-002). Pins:
//   1. an entry queued while ip_reset runs (tunnel lookup or retries) stays on
//      ip:queue for the next run;
//   2. a failed tunnel lookup puts the taken entries back, in order;
//   3. a retry never pushes to ip:queue, so no entry can loop forever;
//   4. a backlog past the per-run limit stays queued, and one malformed entry
//      does not cost the others;
//   5. the same for offline_alert (online:queue) and system_reset_totalizer.
// No database, no Redis: the pg pool is stubbed and redis_instance is an
// in-memory fake, so the real queue code runs. The pull scripts are fakes.
// Run from the repo root:  node --test jobs/tunnel_reset/ip-queue.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");

// --- stubs, installed BEFORE anything requires them --------------------------
const ROOT = nodePath.join(__dirname, "../..");
const stubModule = (rel, exports) => {
  const file = require.resolve(nodePath.join(ROOT, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const lists = new Map();
const list = (key) => lists.get(key) ?? [];
let after_command = () => {}; // (command, key) => void, runs after each command
const COMMANDS = {
  RPUSH: (key, ...v) => lists.set(key, [...list(key), ...v]).get(key).length,
  LPUSH: (key, ...v) => lists.set(key, [...v.reverse(), ...list(key)]).get(key).length,
  LRANGE: (key, from, to) => list(key).slice(Number(from), Number(to) + 1),
  DEL: (key) => Number(lists.delete(key)),
  LPOP: (key, count) => {
    if (!list(key).length) return null;
    const taken = list(key).slice(0, Number(count));
    lists.set(key, list(key).slice(Number(count)));
    return taken;
  },
};
stubModule("redis/redis_instance", async () => ({
  sendCommand: async ([name, key, ...args]) => {
    const command = name.toUpperCase();
    const result = COMMANDS[command](key, ...args);
    after_command(command, key);
    return result;
  },
  quit: async () => {},
}));

let db_any = async () => [];
stubModule("utils/db/pg-pool", { any: (...a) => db_any(...a), none: async () => {} });
stubModule("utils/db/sql/pg-helpers", { pg_column_sets: { stats: {} } });
require("timers/promises").setTimeout = async () => {}; // ip_reset's 5 s settle wait

const reset_tunnel = require("./index");
const { insertHeartbeat } = require("../../util/tools/offline_alert");
const { increment_system_reset_totals } = require("../../util/tools/system_reset_totalizer");
const exec_hhm_data_grab = require("../../read/exec-hhm_data_grab");
const exec_phil_cv_data_grab = require("../../read/exec-phil_cv_data_grab");
const exec_list_dirs = require("../../read/exec-list_dirs");
const execRsync = require("../mmb/read/exec-rsync");

// ip_reset calls the MMB script by a cwd-relative path: run in a temp dir that
// holds a fake one, which fails the way an unreachable box does.
const CONN_ERR = "ssh: connect to host 10.0.0.1 port 22: Connection timed out";
const work_dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "ipqueue-"));
const writeScript = (rel, body) => {
  const file = nodePath.join(work_dir, rel);
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return file;
};
writeScript("jobs/mmb/read/sh/rsync_mmb.sh", `echo "${CONN_ERR}" >&2\nexit 255`);
process.chdir(work_dir);
test.after(() => {
  process.chdir(ROOT);
  fs.rmSync(work_dir, { recursive: true, force: true });
});

const mmbEntry = (id) => ({
  id,
  mmb_ip: "10.0.0.1",
  data_source: "mmb",
  rsyncShArgs: [id, "v2.log", "/tmp/x.log", "10.0.0.1", "user"],
});
const push = (key, ...entries) =>
  COMMANDS.RPUSH(key, ...entries.map((e) => JSON.stringify(e)));
const ids = (key) => list(key).map((raw) => JSON.parse(raw).id);
const newRunLog = () => ({ run_id: "t", log_events: [], timers: new Map() });
const once = (fn) => {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
};
test.beforeEach(() => {
  lists.clear();
  after_command = () => {};
  db_any = async () => [];
});

// --- ip_reset -----------------------------------------------------------------

test("ip_reset: an entry queued during the retries stays for the next run", async () => {
  push("ip:queue", mmbEntry("SMETEST1"));
  const late = once(() => push("ip:queue", mmbEntry("SMETEST2")));
  // the retry's own result landing on online:queue = we are mid-run
  after_command = (command, key) => {
    if (command === "RPUSH" && key === "online:queue") late();
  };

  await reset_tunnel(newRunLog());
  assert.deepEqual(ids("online:queue"), ["SMETEST1"]);
  assert.deepEqual(ids("ip:queue"), ["SMETEST2"]);

  await reset_tunnel(newRunLog());
  assert.deepEqual(ids("online:queue"), ["SMETEST1", "SMETEST2"]);
  assert.deepEqual(ids("ip:queue"), []);
});

test("ip_reset: an entry queued during the tunnel lookup stays for the next run", async () => {
  push("ip:queue", mmbEntry("SMETEST1"));
  db_any = async () => {
    push("ip:queue", mmbEntry("SMETEST2"));
    return [];
  };
  await reset_tunnel(newRunLog());
  assert.deepEqual(ids("online:queue"), ["SMETEST1"]);
  assert.deepEqual(ids("ip:queue"), ["SMETEST2"]);
});

test("ip_reset: a failed tunnel lookup puts the entries back, ahead of newer ones", async () => {
  push("ip:queue", mmbEntry("SMETEST1"), mmbEntry("SMETEST2"));
  db_any = async () => {
    push("ip:queue", mmbEntry("SMETEST3"));
    throw new Error("db down");
  };
  await reset_tunnel(newRunLog());
  assert.deepEqual(ids("ip:queue"), ["SMETEST1", "SMETEST2", "SMETEST3"]);
  assert.deepEqual(JSON.parse(list("ip:queue")[0]), mmbEntry("SMETEST1"));
  assert.deepEqual(ids("online:queue"), []);
});

test("ip_reset: a malformed entry is logged and dropped, the others are retried", async () => {
  push("ip:queue", mmbEntry("SMETEST1"));
  COMMANDS.RPUSH("ip:queue", "{not json", "null");
  push("ip:queue", mmbEntry("SMETEST2"));
  const run_log = newRunLog();
  await reset_tunnel(run_log);
  assert.deepEqual(ids("online:queue").sort(), ["SMETEST1", "SMETEST2"]);
  assert.deepEqual(list("ip:queue"), []);
  const warning = run_log.log_events.find((e) => e.type === "WARN" && e.note?.malformed);
  assert.deepEqual(warning.note.malformed, ["{not json", "null"]);
});

test("ip:queue: a backlog past the per-run limit stays queued", async () => {
  const { take_redis_ip_queue } = require("../../redis");
  push("ip:queue", ...Array.from({ length: 1005 }, (_, i) => ({ id: i })));
  const { entries } = await take_redis_ip_queue();
  assert.equal(entries.length, 1000);
  assert.deepEqual(ids("ip:queue"), [1000, 1001, 1002, 1003, 1004]);
});

// Every branch that can push to ip:queue, on every exec wrapper a retry uses.
test("retries (ip_reset = true) never push to ip:queue; first attempts do", async () => {
  const failures = {
    "stderr, exit 0": writeScript("stderr0.sh", `echo "${CONN_ERR}" >&2`),
    "stdout, exit 0": writeScript("stdout0.sh", `echo "${CONN_ERR}"`),
    "stderr, exit 255": writeScript("stderr255.sh", `echo "${CONN_ERR}" >&2\nexit 255`),
    "timeout, exit 124": writeScript("exit124.sh", "exit 124"),
  };
  const sys = () => ({ id: "SMETEST1", host_ip: "10.0.0.1" });
  const at = "2026-12-31 00:00:00";
  const wrappers = {
    exec_hhm_data_grab: (script, retry) =>
      exec_hhm_data_grab("job", newRunLog(), "SMETEST1", script, sys(), [], at, retry),
    exec_phil_cv_data_grab: (script, retry) =>
      exec_phil_cv_data_grab("job", newRunLog(), "SMETEST1", script, sys(), [], "last_phil_cv_lod", at, retry),
    exec_list_dirs: (script, retry) =>
      exec_list_dirs("job", newRunLog(), "SMETEST1", script, sys(), [], at, retry),
    execRsync: (script, retry) =>
      execRsync(newRunLog(), "job", "SMETEST1", script, mmbEntry("SMETEST1").rsyncShArgs, at, true, retry),
  };
  for (const [name, run] of Object.entries(wrappers)) {
    for (const [failure, script] of Object.entries(failures)) {
      lists.clear();
      await run(script, true);
      assert.deepEqual(ids("ip:queue"), [], `${name}: ${failure}`);
    }
    // proves the check above can fail
    lists.clear();
    await run(failures["stderr, exit 255"], false);
    assert.deepEqual(ids("ip:queue"), ["SMETEST1"], `${name}: first attempt`);
  }
});

// --- offline_alert ------------------------------------------------------------

test("offline_alert: an entry queued right after the read stays for the next run", async () => {
  push("online:queue", { id: "SMETEST1", data_source: "hhm" });
  after_command = once(() => push("online:queue", { id: "SMETEST2", data_source: "hhm" }));
  const queries = [];
  db_any = async (q) => void queries.push(q);

  await insertHeartbeat(newRunLog());
  assert.deepEqual(ids("online:queue"), ["SMETEST2"]);
  await insertHeartbeat(newRunLog());
  assert.deepEqual(ids("online:queue"), []);

  const upserts = queries.filter((q) => q.includes("alert.offline_hhm_conn"));
  assert.equal(upserts.length, 2);
  assert.match(upserts[0], /SMETEST1/);
  assert.match(upserts[1], /SMETEST2/);
});

test("offline_alert: more than 1001 entries are all written", async () => {
  push("online:queue", ...Array.from({ length: 1500 }, (_, i) => ({ id: `T${i}`, data_source: "mmb" })));
  let sql = "";
  db_any = async (q) => {
    if (q.includes("alert.offline_mmb_conn")) sql += q;
    return [];
  };
  await insertHeartbeat(newRunLog());
  assert.match(sql, /'T1499'/);
  assert.deepEqual(list("online:queue"), []);
});

// --- system_reset_totalizer ---------------------------------------------------

test("totalizer: an entry queued right after the read is counted by the next run", async () => {
  const key = "system_reset_totalizer:queue";
  push(key, { id: "SMETEST1", data_source: "hhm" });
  after_command = once(() => push(key, { id: "SMETEST2", data_source: "mmb" }));
  const counted = [];
  db_any = async (_q, [id]) => void counted.push(id);

  await increment_system_reset_totals(newRunLog());
  assert.deepEqual(counted, ["SMETEST1"]);
  assert.deepEqual(ids(key), ["SMETEST2"]);
  await increment_system_reset_totals(newRunLog());
  assert.deepEqual(counted, ["SMETEST1", "SMETEST2"]);
  assert.deepEqual(ids(key), []);
});

test("totalizer: a malformed entry and a backlog past 1001 cost no counts", async () => {
  const key = "system_reset_totalizer:queue";
  COMMANDS.RPUSH(key, "{not json");
  push(key, ...Array.from({ length: 1500 }, (_, i) => ({ id: `T${i}`, data_source: "mmb" })));
  let counted = 0;
  db_any = async () => void counted++;
  const run_log = newRunLog();
  await increment_system_reset_totals(run_log);
  assert.equal(counted, 1500);
  assert.deepEqual(list(key), []);
  const warning = run_log.log_events.find((e) => e.type === "WARN" && e.note?.malformed);
  assert.deepEqual(warning.note.malformed, ["{not json"]);
});
