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
const { catchQueueRecord } = require("../../../util/tools/catch_queue_record");
const {
  type: { I, W, E },
  tag: { cal, det, cat, seq, qaf }
} = require("../../../utils/logger/enums");

const PHASE = "remote_rsync";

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

  const exec_started = Date.now();
  try {
    const { stdout, stderr } = await execFile(rsyncShPath, rsyncShArgs);

    const fileSizeAfterRsync = parseInt(stdout);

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
    // do. rsync_mmb.sh has no coreutils `timeout` today, so exit 124 is rare
    // here; the rule still holds if one is added.
    const timeout = timeoutShape(error, {
      elapsed_ms: Date.now() - exec_started,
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

    // execFile timeout (GNU timeout wrapper) - ambiguous outcome.
    if (error.code === 124) {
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
