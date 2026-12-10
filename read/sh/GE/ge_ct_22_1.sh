#!/bin/bash
[ ! -d "$4" ] && mkdir $4

# Incremental pull (2026-12-10). mget re-downloaded every file on every run
# (~37 MB for SME21855) and, over slow site links, ran into `timeout 240`
# mid-download (SME21855, SME15218). `mirror` fetches a file only when its
# size or mtime differs from the local copy, so unchanged files are skipped;
# grown, rotated (messages.N) and truncated local files are fetched again.
# Not --only-newer: a truncated local file has a NEWER mtime and would be
# kept. Not -c/--continue: a rewritten file would be appended to.
#   xfer:use-temp-file yes -> download to .in.<name>, rename when complete: a
#     run cut off mid-transfer leaves the previous complete file in place
#     (and a hidden .in.<name> the next run overwrites), never a truncated
#     file under the real name.
#   xfer:make-backup no    -> no <name>~timestamp~ backups.
#   --no-perms             -> local permissions as with mget (umask).
#   -r                     -> no recursion; -I selects files, an absent
#     optional file (e.g. air_bubble_detection_result.csv) is skipped silently.
# Absolute source dirs: a failed `cd` cannot point a mirror at the wrong dir.
# File names, contents and mtimes land exactly as mget left them.
timeout 240 lftp -c "set sftp:connect-program 'ssh -a -x \
    -oKexAlgorithms=+diffie-hellman-group1-sha1 \
    -oHostKeyAlgorithms=+ssh-rsa \
    -oPubkeyAcceptedAlgorithms=+ssh-rsa \
    -oCompression=yes \
    -oConnectTimeout=10 \
    -oServerAliveInterval=10 \
    -oServerAliveCountMax=6';
set net:timeout 10;
set ftp:ssl-allow off;
set net:persist-retries 0;
set net:reconnect-interval-base 5;
set net:max-retries 1;
set xfer:clobber true;
set xfer:make-backup no;
set xfer:use-temp-file yes;
open sftp://$2:$3@$1;
mirror -r --no-perms -I 'gesys*.log' /usr/g/service/log $4;
mirror -r --no-perms \
    -I 'ssw.dastools.hist*' \
    -I 'ssw.calreport.hist' \
    -I 'ssw.GenCal.hist' \
    -I 'ssw.tube_align.hist' \
    -I 'air_bubble_detection_result.csv' \
    -I 'TubeSpits.csv' \
    -I 'image_analysis.csv' \
    -I 'ssw.srv_activity.ref' \
    -I 'ssw.diagSession.hist' \
    /usr/g/service/state $4;
mirror -r --no-perms -I 'messages*' /var/log $4;"
