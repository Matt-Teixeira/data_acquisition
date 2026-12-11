const exec_phil_cv_data_grab = require("../../../read/exec-phil_cv_data_grab");
const { getHhmCreds } = require("../../../sql/qf-provider");
const { decrypt_string } = require("../../../util/encrypt/decrypt");
const { list_new_phil_cv_files } = require("../../../util");
const { get_previous_dir } = require("../../../redis/redis_helpers");
const { philCvScripts } = require("../../../util/tools/phil_cv_scripts");
const { pullAndUnzipDailies } = require("../../hhm/philips/phil_cv_dailies");
const [addLogEvent] = require("../../../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, det, cat, seq, qaf }
} = require("../../../utils/logger/enums");

async function get_philips_cv_data(
  job_id,
  run_log,
  system,
  capture_datetime,
  ip_reset
) {
  let note = { job_id, system: system };
  try {
    await addLogEvent(I, run_log, "get_philips_cv_data", cal, note, null);
    const manufacturer = "Philips";
    const modality = "CV/IR";
    const credentials = await getHhmCreds([manufacturer, modality]); // Change modality in hhm_credentials table to CV/IR

    const daily_dir_acqu_script = `./read/sh/Philips/${system.acquisition_script}`;
    // LOD transport follows the pull's (phil_cv_22.sh -> SFTP, else FTP).
    const lod_dir_acqu_script = philCvScripts(system).lod;
    
    const system_creds = credentials.find((credential) => {
      if (credential.id == system.credentials_group) return true;
    });

    const user = decrypt_string(system_creds.user_enc);
    const pass = decrypt_string(system_creds.password_enc);

    const last_aquired_dir = await get_previous_dir(
      job_id,
      run_log,
      system.id,
      "last_phil_cv_daily"
    );
    // Example: daily_2023_06_19 or daily_20230619

    const last_lod_file = await get_previous_dir(
      job_id,
      run_log,
      system.id,
      "last_phil_cv_lod"
    );
    // Example: lod_20231114_0953

    // Pass last_aquired_dir to list new files post last_aquired_dir
    const { daily_files_to_pull, lod_files_to_pull } =
      await list_new_phil_cv_files(
        job_id,
        run_log,
        system.id,
        system.host_ip,
        last_aquired_dir,
        last_lod_file,
        user,
        pass,
        system,
        capture_datetime,
        true
      );

    if (daily_files_to_pull !== null) {
      // Pull AND unzip, as the main run does. Pulling without unzipping lost
      // every non-newest dir: the next main run unzips only the newest, and
      // hhm_rpp_philips skips a dir with no EventLog.txe for good.
      await pullAndUnzipDailies({
        job_id,
        run_log,
        system,
        script: daily_dir_acqu_script,
        user,
        pass,
        dirs: daily_files_to_pull,
        capture_datetime,
        ip_reset,
      });
    }

    if (lod_files_to_pull !== null) {
      for await (const file of lod_files_to_pull) {
        await exec_phil_cv_data_grab(
          job_id,
          run_log,
          system.id,
          lod_dir_acqu_script,
          system,
          [system.host_ip, user, pass, file],
          "last_phil_cv_lod",
          capture_datetime,
          ip_reset
        );
      }
    }
  } catch (error) {
    console.log(error);
    await addLogEvent(E, run_log, "get_philips_cv_data", cat, note, error);
  }
}

module.exports = get_philips_cv_data;
