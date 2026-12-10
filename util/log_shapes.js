// Shared log-shape helpers used across data_acquisition jobs and exec wrappers.
// Kept here (not in utils/logger) because they assume this app's data shapes
// and should not leak into the shared logger.

// Return a copy of args with the given indexes replaced by "***". The caller's
// live args array is untouched. Default [1, 2] matches the HHM shell-script
// convention of [host_ip, user, password, ...]; callers with a different
// positional layout (e.g. rsync wrappers with user_id elsewhere) pass their own.
const redactArgsForLog = (args, indexes = [1, 2]) => {
  const copy = Array.isArray(args) ? [...args] : [];
  for (const i of indexes) if (i >= 0 && i < copy.length) copy[i] = "***";
  return copy;
};

// --- Secret scrubbing for ERROR objects (SEC-002) ---------------------------
// redactArgsForLog covers the CALL note only. When execFile REJECTS, node's
// error carries the full command line -- credentials included -- in .message
// and .cmd, repeated in .stack. That object then reaches: the cron .out (via
// console.log), `err_msg` in the run log, util.app_run_logs (verbose_log AND
// the warn_error_logs subset ops-dashboard/incident-engine read), and, through
// the unknown-exception branch's connection_error, alert.offline_*_conn.
//
// Secret POSITIONS are the same ones redactArgsForLog masks -- pass the same
// `indexes` to both so the two helpers can never disagree.

const SECRET_MASK = "***";
// Below this length a "secret" would mask innocuous substrings everywhere and
// destroy the diagnostic value of the message (a 1-char user masks every
// occurrence of that letter). Short values are left alone deliberately.
const MIN_SECRET_LEN = 3;

const secretsFromArgs = (args, indexes = [1, 2]) => {
  if (!Array.isArray(args)) return [];
  const out = [];
  for (const i of indexes) {
    const v = args[i];
    if (typeof v === "string" && v.length >= MIN_SECRET_LEN) out.push(v);
  }
  return out;
};

// Literal (non-regex) replacement: credentials routinely contain regex
// metacharacters, so split/join is the only safe form here.
const scrubSecrets = (text, secrets) => {
  if (typeof text !== "string" || !text) return text;
  if (!Array.isArray(secrets) || !secrets.length) return text;
  let out = text;
  for (const s of secrets) out = out.split(s).join(SECRET_MASK);
  return out;
};

// Returns a PLAIN-OBJECT copy of `err` with every credential-bearing field
// scrubbed, preserving the diagnostic fields the exec wrappers branch on.
// Callers must keep branching on the ORIGINAL error and log only this copy.
const redactError = (err, secrets) => {
  if (!err) return err;
  if (!Array.isArray(secrets) || !secrets.length) return err;

  const safe = {
    message: scrubSecrets(err.message, secrets),
    stack: scrubSecrets(err.stack, secrets),
  };
  // Branch-relevant fields must survive verbatim (index.js/exec wrappers read
  // code === 124 and killed === true to classify timeouts).
  for (const k of ["code", "killed", "signal", "status"]) {
    if (err[k] !== undefined) safe[k] = err[k];
  }
  // execFile attaches the command line and the child's captured streams; all
  // three can echo credentials.
  for (const k of ["cmd", "stdout", "stderr"]) {
    if (err[k] !== undefined) safe[k] = scrubSecrets(String(err[k]), secrets);
  }
  return safe;
};

// Preserve the TAIL of a long stream (errors usually live at the end) and
// prepend a marker saying how many chars were dropped. Shared by the exec
// wrappers so every captured stdout/stderr -- success path or CATCH path --
// is bounded the same way before it lands in util.app_run_logs.
const MAX_STREAM_CHARS = 4096;
const truncateStream = (s) => {
  if (typeof s !== "string" || s.length <= MAX_STREAM_CHARS) return s;
  return `...[truncated ${s.length - MAX_STREAM_CHARS} chars]\n${s.slice(-MAX_STREAM_CHARS)}`;
};

// Compact subset of a `systems`-table row for log notes. The full row is
// ~300 chars and repeats per-system per-event; the subset keeps enough for
// debugging across HHM / MMB / philips_mri row shapes. Unknown columns drop.
const SYSTEM_LOG_FIELDS = [
  "id",
  "host_ip",
  "modality",
  "manufacturer",
  "acquisition_script",
  "vpn",
  "system_id",
  "mmb_ip",
  "user_id",
  "host_path",
];
const systemLogShape = (s) => {
  if (!s || typeof s !== "object") return s;
  const out = {};
  for (const k of SYSTEM_LOG_FIELDS) if (s[k] !== undefined) out[k] = s[k];
  return out;
};

// Timeout attribution for the exec wrappers' CATCH paths. A timed-out child
// often leaves an earlier, unrelated error in its output (e.g. an lftp mget
// "No such file" before the hang), so the event read as that error. When the
// exit is a timeout, say so FIRST and name which limit fired.
//   killed === true -> Node's execFile backstop (SIGKILL after exec_ms)
//   code === 124    -> coreutils `timeout`: the outer wrapper (shell_s) if the
//                      run lasted that long, else a `timeout N` inside the script
// Returns null when the error is not a timeout.
const TIMEOUT_PREFIX = "TIMED OUT";
// Every coreutils `timeout N` COMMAND in a script (not lftp settings like
// `set net:timeout 10`, nor expect's `set timeout 45`), in order, with duplicates; plus whether the script
// loops. Empty when the script cannot be read.
const scriptTimeoutCommands = (scriptPath) => {
  try {
    const src = require("fs").readFileSync(scriptPath, "utf8");
    const vals = [
      // `(?<!set\s+)`: expect's / lftp's own `set timeout N` is no command.
      ...src.matchAll(/^[^#\n]*?(?:^|[\s;|&(])(?<!\bset\s+)timeout\s+(\d+)s?(?=\s)/gm),
    ].map((m) => m[1]);
    // A loop keyword at a command position (line start or after ; & |), not
    // the word inside a quoted message.
    const loops = /(?:^|[;&|])[ \t]*(?:while|for|until)\s/m.test(src);
    return { vals, loops };
  } catch {
    return { vals: [], loops: false };
  }
};
const innerScriptTimeouts = (scriptPath) => [
  ...new Set(scriptTimeoutCommands(scriptPath).vals),
];
const timeoutShape = (error, { elapsed_ms, shell_s, exec_ms, script_path } = {}) => {
  if (!error || !(error.code === 124 || error.killed === true)) return null;
  let timeout_limit;
  if (error.killed === true) {
    timeout_limit = `node execFile backstop ${exec_ms}ms`;
  } else if (typeof elapsed_ms === "number" && elapsed_ms >= shell_s * 1000 - 2000) {
    timeout_limit = `outer timeout ${shell_s}s`;
  } else {
    const name = script_path ? require("path").basename(script_path) : "script";
    const inner = script_path ? innerScriptTimeouts(script_path) : [];
    timeout_limit = inner.length
      ? `inner \`timeout ${inner.join("|")}\` in ${name}`
      : `inner timeout in ${name}`;
  }
  // message stays free of run-varying numbers so it fingerprints stably;
  // elapsed time rides in its own field.
  const how = error.killed === true ? "SIGKILL" : "exit 124";
  const message = `${TIMEOUT_PREFIX} (${how}, ${timeout_limit})`;
  const elapsed_s = typeof elapsed_ms === "number" ? Math.round(elapsed_ms / 1000) : null;
  return { timed_out: true, timeout_limit, elapsed_s, message };
};
// Slow-pull early warning. A pull that finishes on its own but used >= warn_pct
// of the limit that would have cut it is drifting toward a time-out.
// The effective limit is the SMALLEST that applies, labelled exactly as
// timeoutShape would name it if it fired:
//   inner `timeout N` in <script> -- only when the script has exactly one
//       `timeout` command and no loop, i.e. N bounds the whole pull (a script
//       with several, or one inside a loop, bounds each call, not the pull);
//   outer timeout <shell_s>s       -- the wrapper's coreutils `timeout`;
//   node execFile backstop <ms>ms  -- the SIGKILL backstop.
// Ties go to the first in that order (the one that fires first).
const SLOW_PULL_PREFIX = "SLOW PULL";
const DEFAULT_SLOW_PULL_WARN_PCT = 75;
const slowPullWarnPct = (raw = process.env.SLOW_PULL_WARN_PCT) => {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_SLOW_PULL_WARN_PCT;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 99 ? n : DEFAULT_SLOW_PULL_WARN_PCT;
};
const pullLimit = ({ shell_s, exec_ms, script_path } = {}) => {
  const candidates = [];
  if (script_path) {
    const { vals, loops } = scriptTimeoutCommands(script_path);
    if (vals.length === 1 && !loops) {
      const name = require("path").basename(script_path);
      candidates.push({
        limit_s: Number(vals[0]),
        timeout_limit: `inner \`timeout ${vals[0]}\` in ${name}`,
      });
    }
  }
  if (Number.isFinite(shell_s) && shell_s > 0) {
    candidates.push({ limit_s: shell_s, timeout_limit: `outer timeout ${shell_s}s` });
  }
  if (Number.isFinite(exec_ms) && exec_ms > 0) {
    candidates.push({
      limit_s: exec_ms / 1000,
      timeout_limit: `node execFile backstop ${exec_ms}ms`,
    });
  }
  if (candidates.length === 0) return null;
  return candidates.reduce((best, c) => (c.limit_s < best.limit_s ? c : best));
};
// { limit_s, pct, timeout_limit } for a pull that took elapsed_ms, or null.
// pct is floored, so a pull shown as 74 never warned at 75.
const pullBudget = ({ elapsed_ms, ...limits } = {}) => {
  const limit = pullLimit(limits);
  if (!limit || typeof elapsed_ms !== "number") return null;
  const pct = Math.floor((elapsed_ms * 100) / (limit.limit_s * 1000));
  return { limit_s: limit.limit_s, pct, timeout_limit: limit.timeout_limit };
};
// null unless the pull used >= warn_pct of its effective limit. The message
// holds no run-varying numbers (threshold and limit are configuration), so
// repeats for one system + script fingerprint together; the numbers ride in
// their own fields.
const slowPullShape = (args = {}, warn_pct = slowPullWarnPct()) => {
  const limit = pullLimit(args);
  const { elapsed_ms } = args;
  if (!limit || typeof elapsed_ms !== "number") return null;
  if (elapsed_ms * 100 < warn_pct * limit.limit_s * 1000) return null;
  return {
    slow_pull: true,
    message: `${SLOW_PULL_PREFIX} (over ${warn_pct}% of limit, ${limit.timeout_limit})`,
    elapsed_s: Math.round(elapsed_ms / 100) / 10,
    limit_s: limit.limit_s,
    pct: Math.floor((elapsed_ms * 100) / (limit.limit_s * 1000)),
    warn_pct,
    timeout_limit: limit.timeout_limit,
  };
};
// Copy of a (scrubbed) error whose message/stack lead with the timeout text, so
// the logger's err_msg (= stack) states the real cause. Never mutates `err`.
const prefixErrorWith = (err, text) => {
  if (!err || !text) return err;
  const base = typeof err === "object" ? err : { message: String(err) };
  return {
    ...base,
    code: base.code,
    killed: base.killed,
    message: `${text}: ${base.message ?? ""}`,
    stack: `${text}: ${base.stack ?? base.message ?? ""}`,
  };
};

module.exports = {
  redactArgsForLog,
  secretsFromArgs,
  scrubSecrets,
  redactError,
  truncateStream,
  systemLogShape,
  timeoutShape,
  prefixErrorWith,
  TIMEOUT_PREFIX,
  pullLimit,
  pullBudget,
  slowPullShape,
  slowPullWarnPct,
  SLOW_PULL_PREFIX,
  DEFAULT_SLOW_PULL_WARN_PCT,
};
