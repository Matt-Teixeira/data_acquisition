#!/bin/bash
# Lists SaveDevData for phil_cv_22.sh systems over SFTP -- the same transport,
# credentials and ssh options as the phil_cv_22.sh pull. FTP (port 21) is not
# reachable on all of these devices from this host (2026-12-10).
#
# Output contract = phil_cv_file_list.sh: ONE space-separated line, parsed
# token-by-token by util/tools/list_new_phil_cv_files.js.
#   cmd:cls-default '' -> bare names (lftp's default "-F" appends "/" to dirs,
#                         which would break the parser's indexOf(previous dir))
#   --sort=name        -> deterministic order whatever the server's readdir order
# Errors go to stderr exactly as the FTP list's do (e.g. "cd: Fatal error:
# max-retries exceeded"), so read/exec-list_dirs.js classifies them the same.
set -f
files=$(timeout 290 lftp -c "set sftp:connect-program 'ssh -oCompression=yes -oConnectTimeout=10 -oServerAliveInterval=10 -oServerAliveCountMax=6 -oKexAlgorithms=+diffie-hellman-group1-sha1 -oHostKeyAlgorithms=+ssh-rsa -oPubkeyAcceptedAlgorithms=+ssh-rsa -oStrictHostKeyChecking=accept-new'; set net:timeout 10; set net:reconnect-interval-base 5; set net:max-retries 1; set net:persist-retries 0; set cmd:fail-exit yes; set cmd:cls-default ''; open sftp://$2:$3@$1;
cd /cygdrive/c/ftproot/SaveDevData;
cls -1 --sort=name")
echo $files
