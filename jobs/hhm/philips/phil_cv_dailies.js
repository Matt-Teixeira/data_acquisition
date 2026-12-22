// Philips CV: pull new daily dirs (and, on the ip_reset retry, unzip them).
//
// Shared by the main CV run (jobs/hhm/philips/philips_cv.js) and the ip_reset
// retry (jobs/tunnel_reset/philips/philips_cv.js). The retry used to pull
// WITHOUT unzipping; the next main run's backfill unzips only the newest dir,
// and hhm_rpp_philips skips a daily dir that has no EventLog.txe for good. So
// any daily pulled by the retry that was not the newest was never parsed
// (SME20596 daily_2026_12_08 on 2026-12-10: ~36 h of events). Each export
// covers only the time since the previous one, so a skipped dir is lost data.
const exec_phil_cv_data_grab = require("../../../read/exec-phil_cv_data_grab");
const exec_phil_cv_unzip = require("../../../read/exec-phil_cv_unzip");

const PARSE_EVENT_ZIP = "./read/sh/Philips/parse_event_zip.sh";

// Pull each dir; return the dirs that were fetched cleanly.
// exec_phil_cv_data_grab contract: `false` / `null` on any failure path
// (timeout kill, connection error, extraction error, unknown exception); a
// successful fetch returns stdout -- a STRING, which can legitimately be
// empty -- so check for the failure sentinels, not falsiness.
async function pullDailies({
  job_id,
  run_log,
  system,
  script,
  user,
  pass,
  dirs,
  capture_datetime,
  ip_reset = false,
}) {
  const fetched = [];
  for (const dir of dirs) {
    const result = await exec_phil_cv_data_grab(
      job_id,
      run_log,
      system.id,
      script,
      system,
      [system.host_ip, user, pass, dir],
      "last_phil_cv_daily",
      capture_datetime,
      ip_reset
    );
    if (result !== false && result !== null) fetched.push(dir);
  }
  return fetched;
}

// The ip_reset retry: pull, then unzip each dir fetched cleanly. A dir whose
// fetch failed is NOT unzipped (and since CV-1b its download is staged, so it
// has no Event.zip to unzip). The main run pulls with pullDailies and then
// runs the unzip sweep (util/tools/phil_cv_unzip_sweep.js), which also picks
// up any dir this retry fetched but could not unzip.
async function pullAndUnzipDailies(opts) {
  const fetched = await pullDailies(opts);
  const { job_id, run_log, system } = opts;
  for (const dir of fetched) {
    await exec_phil_cv_unzip(job_id, run_log, system.id, PARSE_EVENT_ZIP, system, dir);
  }
  return fetched;
}

module.exports = { pullDailies, pullAndUnzipDailies, PARSE_EVENT_ZIP };
