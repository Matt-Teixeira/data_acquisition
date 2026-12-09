// utils/vpn/get-tunnels-by-ip.test.js — NO TUNNEL FOUND names its system(s).
// Run from the repo root:  node --test utils/vpn/get-tunnels-by-ip.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const nodePath = require("path");

const stubModule = (rel, exports) => {
  const file = require.resolve(nodePath.join(__dirname, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const TUNNELS = [{ remote_subnet_ip: "10.0.0.1", endpoint_id: 1, tunnel_id: 7 }];
stubModule("../db/pg-pool", { any: async () => TUNNELS, none: async () => {} });
stubModule("../db/sql/pg-helpers", { pg_column_sets: {} });

const getTunnelsByIP = require("./get-tunnels-by-ip");
const newRunLog = () => ({ run_id: "t", log_events: [], timers: new Map() });

test("NO TUNNEL FOUND carries system_id / system_ids; txt and ip unchanged", async () => {
  const run_log = newRunLog();
  const out = await getTunnelsByIP(run_log, ["10.0.0.1", "10.9.9.9"], {
    "10.0.0.1": ["SME00001"],
    "10.9.9.9": ["SME00002", "SME00003"],
  });
  assert.deepEqual(out, [{ ip: "10.0.0.1", endpoint_id: 1, tunnel_id: 7 }]);
  const warns = run_log.log_events.filter((e) => e.type === "WARN");
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0].note, {
    ip: "10.9.9.9",
    txt: "NO TUNNEL FOUND",
    system_id: "SME00002",
    system_ids: ["SME00002", "SME00003"],
  });
});

test("old two-argument call still works (system_id null)", async () => {
  const run_log = newRunLog();
  await getTunnelsByIP(run_log, ["10.9.9.9"]);
  const w = run_log.log_events.find((e) => e.type === "WARN");
  assert.equal(w.note.system_id, null);
  assert.deepEqual(w.note.system_ids, []);
});
