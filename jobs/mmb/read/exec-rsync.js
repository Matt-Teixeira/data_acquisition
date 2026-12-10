const util = require("util");
const execFile = util.promisify(require("child_process").execFile);
const {
  add_to_redis_queue,
  add_to_online_queue,
  add_system_reset_totalizer
} = require("../../../redis");
const {
  extractConnectionError,
  isAccessFailure,
  connection_regexes
} = require("../../../util/tools/connection_regex");

const [addLogEvent] = require("../../../utils/logger/log");
const {
  redactArgsForLog,
  timeoutShape,
  prefixErrorWith,
} = require("../../../util/log_shapes");
const { logSlowPull } = require("../../../util/slow_pull");
const { catchQueueRecord } = require("../../../util/tools/catch_queue_record");
const {
  type: { I, W, E },
  tag: { cal, det, cat, seq, qaf }
} = require("../../../utils/logger/enums");

const PHASE = "remote_rsync";

// Hang backstop. rsync --timeout=60 and ssh ServerAlive only catch a stall
// once the transfer is up; nothing bounds the pull as a whole (ssh has no
// ConnectTimeout, a trickling transfer never stalls). Every cron job holds a
// `flock -n` lock, so one hung pull would silently skip every later run of
// its job. Same two layers as read/exec-remote_rsync.js: coreutils `timeout`
// fires first (exit 124); the Node backstop (SIGKILL) covers a child that
// ignores TERM. 300s default: 14 days of demo_systems pulls maxed at 16s,
// every MMB box but one at 121s (SME02583, up to 761s, not pulled by this
// app since 2026-12-03 -- raise this if it comes back). Read per call so a
// test or a one-off run can override it.
const DEFAULT_MMB_RSYNC_SHELL_TIMEOUT_S = 300;
const EXEC_MAX_BUFFER = 10 * 1024 * 1024;

/*
run_log,
job_id,
system.id,
`./jobs/mmb/read/sh/rsync_mmb.sh`,
system.rsyncShArgs,
capture_datetime,
true
*/

const execRsync = async (
  run_log,
  job_id,
  sme,
  rsyncShPath,
  rsyncShArgs,
  capture_datetime,
  vpn,
  ip_reset = false
) => {
  // THIS FUNCTION SYNCS A REMOTE FILE TO A LOCAL MIRROR AND RETURNS THE NEWLY SYNCED FILE SIZE
  let note = {
    job_id,
    sme: sme,
    rsyncShPath: rsyncShPath,
    // rsyncShArgs = [sme, remote_path, local_path, ip_address, user_id]; redact user_id at index 4.
    rsyncShArgs: redactArgsForLog(rsyncShArgs, [4])
  };
  await addLogEvent(I, run_log, "execRsync", cal, note, null);

  const shell_s =
    Number(process.env.MMB_RSYNC_SHELL_TIMEOUT_S) ||
    DEFAULT_MMB_RSYNC_SHELL_TIMEOUT_S;
  const exec_ms = shell_s * 1000 + 30_000;
  const exec_started = Date.now();
  try {
    const { stdout, stderr } = await execFile(
      "timeout",
      [`${shell_s}s`, rsyncShPath, ...rsyncShArgs],
      { timeout: exec_ms, killSignal: "SIGKILL", maxBuffer: EXEC_MAX_BUFFER }
    );

    const fileSizeAfterRsync = parseInt(stdout);

    const pull_elapsed_ms = Date.now() - exec_started;

    await addLogEvent(I, run_log, "execRsync", det, {
      job_id,
      sme,
      fileSizeAfterRsync
    }, null);

    // Check stdout/stderr for classifiable partial-transfer / file-missing
    // signals even on a "success" exit - rsync can exit 0 while logging
    // skipped files. Rare, but keeps the signal path consistent.
    const extracted = extractConnectionError(
      [stdout, stderr].filter(Boolean).join("\n"),
      connection_regexes
    );

    // Succeeded, but near its limit? (log event only.) Success ONLY: rsync can
    // exit 0 on a failed transfer, and the classifier reads slow_pull as
    // "data was acquired" -- so skip when the output classifies as a failure.
    if (!extracted || extracted.successful_acquisition) {
      await logSlowPull(run_log, "execRsync", { job_id, system_id: sme }, {
        elapsed_ms: pull_elapsed_ms, shell_s, exec_ms, script_path: rsyncShPath,
      });
    }

    if (capture_datetime !== "ip_reset") {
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

    return fileSizeAfterRsync;
  } catch (error) {
    // Timed out? Lead with that (err_msg + note.message), as the HHM wrappers
    // do, naming the limit that fired.
    const timeout = timeoutShape(error, {
      elapsed_ms: Date.now() - exec_started,
      shell_s,
      exec_ms,
      script_path: rsyncShPath,
    });
    await addLogEvent(
      E,
      run_log,
      "execRsync",
      cat,
      timeout ? { job_id, sme, ...timeout } : { job_id, sme },
      timeout ? prefixErrorWith(error, timeout.message) : error
    );

    // Classify against everything we have: error.message + stderr + stdout.
    const error_text = [error.message, error.stderr, error.stdout]
      .filter(Boolean)
      .join("\n");
    const extracted = extractConnectionError(error_text, connection_regexes);

    // system object used for ip:queue retry (matches tunnel_reset expectations)
    const system = {
      id: rsyncShArgs[0],
      vpn: vpn,
      mmb_ip: rsyncShArgs[3],
      data_source: "mmb",
      rsyncShArgs,
      rsyncShPath,
      capture_datetime
    };

    // Connection-layer error: first attempt goes to ip:queue for tunnel-reset
    // retry; second attempt (ip_reset=true) lands on online:queue as failed.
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

    // Extraction-layer error: land on online:queue with the classification,
    // no tunnel-reset retry. Auth / host-key failures count as offline
    // (isAccessFailure); file missing / partial do not.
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
    // Ambiguous outcome: first attempt retries via ip:queue (tunnel_reset),
    // second lands failed as hanging_exec -- same as the HHM / Philips paths.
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

    // UNKNOWN EXCEPTION - surface to DB rather than silently returning null.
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

module.exports = execRsync;
