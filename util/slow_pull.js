// Slow-pull early warning for the exec wrappers (see slowPullShape in
// util/log_shapes.js). A pull that SUCCEEDED but used >= SLOW_PULL_WARN_PCT
// (default 75) of the limit that would have cut it gets ONE WARN event, so a
// system drifting toward time-outs surfaces as an incident before it fails.
// Success only: the classifier's slow_pull entry says successful_acquisition
// (incident-engine reports "data was acquired"), so the wrappers call this only
// once they have judged the pull a success -- never from a catch path, a
// timeout, or an exit-0 run whose output classifies as a failure. A failed run
// logs its own failure event instead.
//
// A log event only: it never touches the queue record, alert.offline_*,
// routing or run_outcome, and a failure to log it is swallowed.
// Fingerprint: constant func (the wrapper's) + tag DETAILS + type WARN +
// note.message "SLOW PULL (over 75% of limit, <limit>)" (no per-run numbers);
// the system rides in note.system_id; elapsed_s / limit_s / pct are fields.
const [addLogEvent] = require("../utils/logger/log");
const {
  type: { W },
  tag: { det },
} = require("../utils/logger/enums");
const { slowPullShape } = require("./log_shapes");

const logSlowPull = async (run_log, func, { job_id, system_id }, limits) => {
  try {
    const slow = slowPullShape(limits);
    if (!slow) return null;
    await addLogEvent(W, run_log, func, det, { job_id, system_id, ...slow }, null);
    return slow;
  } catch {
    return null;
  }
};

module.exports = { logSlowPull };
