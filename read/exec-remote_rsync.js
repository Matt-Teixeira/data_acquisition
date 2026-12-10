const util = require("util");
const execFile = util.promisify(require("child_process").execFile);
const {
  add_to_redis_queue,
  add_to_online_queue,
  add_system_reset_totalizer
} = require("../redis");
const {
  extractConnectionError,
  isAccessFailure,
  connection_regexes
} = require("../util/tools/connection_regex");
const [addLogEvent] = require("../utils/logger/log");
const {
  redactArgsForLog,
  timeoutShape,
  prefixErrorWith,
} = require("../util/log_shapes");
const { logSlowPull } = require("../util/slow_pull");
const { catchQueueRecord } = require("../util/tools/catch_queue_record");
const {
  type: { I, W, E },
  tag: { cal, det, cat, seq, qaf }
} = require("../utils/logger/enums");

const PHASE = "remote_rsync";

// Rsync transfers can legitimately exceed the default SHELL_TIMEOUT_S, so
// this helper uses a dedicated (longer) shell timeout. Same two-layer pattern
// as exec-hhm_data_grab: coreutils `timeout` fires first (exit 124); Node
// backstop fires for scripts that trap TERM.
const RSYNC_SHELL_TIMEOUT_S = Number(process.env.RSYNC_SHELL_TIMEOUT_S) || 600;
const EXEC_TIMEOUT_MS = Number(process.env.EXEC_TIMEOUT_MS) || 120_000;
const EXEC_MAX_BUFFER = 10 * 1024 * 1024;

const exec_remote_rsync = async (
  job_id,
  run_log,
  sme,
  rsyncShPath,
  rsyncShArgs,
  capture_datetime = null,
  ip_reset = false
) => {
  let note = {
    job_id,
    system_id: sme,
    rsync_path: rsyncShPath,
    // rsyncShArgs = [user_id, mmb_ip, dest_path]; redact user_id at index 0.
    args: redactArgsForLog(rsyncShArgs, [0])
  };

  const resolvedExecMs = Math.max(
    EXEC_TIMEOUT_MS,
    RSYNC_SHELL_TIMEOUT_S * 1000 + 30_000
  );
  const exec_started = Date.now();
  try {
    await addLogEvent(I, run_log, "exec_remote_rsync", cal, note, null);
    const { stdout, stderr } = await execFile(
      "timeout",
      [`${RSYNC_SHELL_TIMEOUT_S}s`, rsyncShPath, ...rsyncShArgs],
      {
        timeout: resolvedExecMs,
        killSignal: "SIGKILL",
        maxBuffer: EXEC_MAX_BUFFER,
      }
    );

    // Check for classifiable signals even on success (rsync can exit 0
    // while logging skipped files).
    const extracted = extractConnectionError(
      [stdout, stderr].filter(Boolean).join("\n"),
      connection_regexes
    );

    // Finished on its own but near its limit? (log event only)
    await logSlowPull(run_log, "exec_remote_rsync", { job_id, system_id: sme }, {
      elapsed_ms: Date.now() - exec_started, shell_s: RSYNC_SHELL_TIMEOUT_S, exec_ms: resolvedExecMs, script_path: rsyncShPath,
    });

    // Success-path breadcrumb. Pre-fix this function only logged on CATCH,
    // so a successful rsync invocation was invisible in the JSON log — only
    // the downstream add_to_online_queue event hinted that it ran. Pattern
    // matches read/exec-hhm_data_grab.js. Surface the classifier's verdict
    // so audits can see partial-pull tagging without dumping Redis.
    await addLogEvent(I, run_log, "exec_remote_rsync", det, {
      job_id,
      system_id: sme,
      classified_category: extracted ? extracted.error_category : null,
      classified_success: extracted ? extracted.successful_acquisition : true,
    }, null);

    if (capture_datetime !== null && capture_datetime !== "ip_reset") {
      await add_to_online_queue(job_id, run_log, {
        id: sme,
        capture_datetime,
        successful_acquisition: extracted ? extracted.successful_acquisition : true,
        data_source: "mmb",
        host_intervention: extracted ? extracted.manual_intervention : false,
        connection_error: extracted ? extracted.message : null,
        conn_err: isAccessFailure(extracted),
        error_category: extracted ? extracted.error_category : null,
        phase: PHASE
      });
    }

    return;
  } catch (error) {
    console.log(error);
    // Timed out? Lead with that (err_msg + note.message), as the HHM wrappers do.
    const timeout = timeoutShape(error, {
      elapsed_ms: Date.now() - exec_started,
      shell_s: RSYNC_SHELL_TIMEOUT_S,
      exec_ms: resolvedExecMs,
      script_path: rsyncShPath,
    });
    // Finished on its own but near its limit? (log event only)
    if (!timeout) {
      await logSlowPull(run_log, "exec_remote_rsync", { job_id, system_id: sme }, {
        elapsed_ms: Date.now() - exec_started, shell_s: RSYNC_SHELL_TIMEOUT_S, exec_ms: resolvedExecMs, script_path: rsyncShPath,
      });
    }
    await addLogEvent(
      E,
      run_log,
      "exec_remote_rsync",
      cat,
      timeout ? { ...note, ...timeout } : note,
      timeout ? prefixErrorWith(error, timeout.message) : error
    );

    // Without capture_datetime the caller hasn't opted into queue writing
    // (preserves backwards compat for any non-MMB caller that used this
    // helper historically). Bail after logging.
    if (capture_datetime === null) {
      return null;
    }

    const error_text = [error.message, error.stderr, error.stdout]
      .filter(Boolean)
      .join("\n");
    const extracted = extractConnectionError(error_text, connection_regexes);

    const system = {
      id: sme,
      data_source: "mmb",
      rsyncShArgs,
      rsyncShPath,
      capture_datetime
    };

    if (extracted?.connection_error) {
      if (ip_reset) {
        await add_to_online_queue(job_id, run_log, {
          id: sme,
          capture_datetime,
          data_source: "mmb",
          // timed out -> never a success (util/tools/catch_queue_record.js)
          ...catchQueueRecord(extracted, timeout),
          phase: PHASE
        });
        return null;
      }
      await add_to_redis_queue(job_id, run_log, system);
      await add_system_reset_totalizer(job_id, run_log, {
        id: sme,
        data_source: "mmb"
      });
      return null;
    }

    // Auth / host-key failures count as offline (isAccessFailure);
    // file missing / partial do not.
    if (extracted?.extraction_error) {
      await add_to_online_queue(job_id, run_log, {
        id: sme,
        capture_datetime,
        data_source: "mmb",
        // timed out -> never a success; MMB keeps its own conn_err rule
        ...catchQueueRecord(extracted, timeout, { conn_err: isAccessFailure(extracted) }),
        phase: PHASE
      });
      return null;
    }

    // error.code === 124: coreutils `timeout` wrapper killed the child.
    // error.killed === true: Node's execFile { timeout } option fired SIGKILL.
    if (error.code === 124 || error.killed === true) {
      if (ip_reset) {
        await add_to_online_queue(job_id, run_log, {
          id: sme,
          capture_datetime,
          successful_acquisition: false,
          data_source: "mmb",
          host_intervention: false,
          connection_error: "execFile timed out",
          conn_err: true,
          error_category: "hanging_exec",
          phase: PHASE
        });
        return null;
      }
      await add_to_redis_queue(job_id, run_log, system);
      await add_system_reset_totalizer(job_id, run_log, {
        id: sme,
        data_source: "mmb"
      });
      return null;
    }

    // UNKNOWN EXCEPTION - surface to DB rather than silently swallowing.
    await add_to_online_queue(job_id, run_log, {
      id: sme,
      capture_datetime,
      successful_acquisition: false,
      data_source: "mmb",
      host_intervention: false,
      connection_error: (error?.message || "unknown error").slice(0, 500),
      conn_err: true,
      error_category: "unknown",
      phase: PHASE
    });
    return null;
  }
};

module.exports = exec_remote_rsync;
