// The online:queue fields for a regex-matched failure on an exec wrapper's
// CATCH path (offline_alert later writes them to alert.offline_hhm_conn).
//
// RULE: a timed-out child is NEVER a successful acquisition. A pull that hangs
// often leaves an earlier file-level reply in its output (SME21855 2026-12-08:
// "mget: Access failed: No such file", then the inner `timeout 240` fired). That
// reply matches file_missing_partial, whose successful_acquisition is TRUE, so
// the hung pull used to be recorded as a success. When the child timed out:
//   - successful_acquisition: false, always.
//   - a FILE-LEVEL match (not connection_error) is replaced by the timeout:
//     error_category "hanging_exec", connection_error = the timeout message
//     (e.g. "TIMED OUT (exit 124, inner `timeout 240` in ge_ct_22_1.sh)").
//     conn_err stays false: the file-level reply proves the box answered, and
//     offline_alert's rule is that file-level failures are NOT offline (so
//     capture_datetime still advances, as for rsync_source_missing/file_missing).
//   - host_intervention keeps the matched entry's flag (a permission-denied
//     partial still needs a human, timed out or not).
//   - a CONNECTION match keeps its own, more specific category; those entries
//     are already successful_acquisition false.
// Readers of these columns (checked 2026-12-09): ops-dashboard (lib/connectivity:
// successful_acquisition false -> OFFLINE; capture age from capture_datetime),
// reports (get-unsuccessful-acqu-hhm lists successful_acquisition false;
// alert-processor ages capture_datetime; alert-notify reads host_intervention).
//
// extracted: a connection_regexes entry; timeout: timeoutShape() result or null.
const catchQueueRecord = (extracted, timeout) => {
  const record = {
    successful_acquisition: extracted.successful_acquisition,
    host_intervention: extracted.manual_intervention,
    connection_error: extracted.message,
    conn_err: extracted.connection_error,
    error_category: extracted.error_category,
  };
  if (!timeout) return record;
  record.successful_acquisition = false;
  if (!extracted.connection_error) {
    record.connection_error = timeout.message;
    record.error_category = "hanging_exec";
  }
  return record;
};

module.exports = { catchQueueRecord };
