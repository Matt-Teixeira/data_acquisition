// Philips CV: which scripts a system uses, and where its files live locally.
//
// Transport follows the system's pull script. phil_cv_22.sh systems pull over
// SFTP, so their listing and LOD pull use SFTP too (FTP/port 21 is not
// reachable on all of them from this host, 2026-12-10). Every other CV system
// (phil_cv_21.sh) keeps FTP for all three steps.
const path = require("path");

const DIR = "./read/sh/Philips";
const SFTP_PULL_SCRIPTS = new Set(["phil_cv_22.sh"]);

function philCvScripts(system) {
  const sftp = SFTP_PULL_SCRIPTS.has(system?.acquisition_script);
  return {
    transport: sftp ? "sftp" : "ftp",
    list: `${DIR}/${sftp ? "phil_cv_22_file_list.sh" : "phil_cv_file_list.sh"}`,
    lod: `${DIR}/${sftp ? "phil_cv_22_lod.sh" : "phil_cv_21_lod.sh"}`,
  };
}

// Where read/exec-phil_cv_data_grab.js writes (<cwd>/files/<SME>/<dir>) and
// read/exec-phil_cv_unzip.js reads. The existence check must look HERE: it
// used to look in <cwd>/files/files/<SME>, never found the zip, and re-pulled
// the last daily dir on every run.
const philCvLocalDir = (sme, cwd = process.cwd()) =>
  path.join(cwd, "files", sme);

module.exports = { philCvScripts, philCvLocalDir, SFTP_PULL_SCRIPTS };
