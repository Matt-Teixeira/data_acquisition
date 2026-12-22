#!/bin/bash
[ ! -d "$4" ] && mkdir $4

# Fetch sysError.log only when it changed (2026-12-11). mget re-downloaded it
# every run; on SME08640 that was 8 s for an unchanged 0.6 MB file.
#   mirror -r -I sysError.log . $4 : fetch only if size or mtime differ
#                                    (keeps the remote mtime, as mget did)
#   && glob --exist sysError.lo[g] : mirror is SILENT when the file is missing,
#                                    so check it exists (the [g] forces a real
#                                    listing; a literal name is never checked)
#   || mget sysError.log -O $4     : file missing -> the original mget, with
#                                    its original error and exit 1; mirror
#                                    failed -> fall back to today's whole fetch
#   xfer:use-temp-file / make-backup no: a cut-off never truncates the real
#                                    file, and no ~timestamp~ backups
#
# sysErrorPrev.log (port of PROD da90c48): GE renames sysError.log to
# sysErrorPrev.log when it starts a new file; hhm_rpp_ge reads the old file's
# unread tail from it on rotation (read/syserror_file.js, PLAN-CV-INSIGHTS.md
# D5). Mirrored in the same session, BEFORE the sysError.log fetch, so lftp's
# exit status stays sysError.log's (it is the last command's; cmd:fail-exit is
# off). mirror fetches it only when it changed (i.e. after a rotation) and is
# silent when it is missing (no previous file yet). If it lands but the
# sysError.log fetch then fails, the parser ignores it: it reads
# sysErrorPrev.log only when sysError.log itself shows a rotation.

timeout 240 lftp -c "
set net:timeout 10;
set net:persist-retries 0;
set net:reconnect-interval-base 5;
set net:reconnect-interval-max 5;
set net:max-retries 1;
set ftp:ssl-allow off;
set xfer:clobber true;
set xfer:make-backup no;
set xfer:use-temp-file yes;
open ftp://$2:$3@$1;
cd /C/Program\ Files/GE\ Medical\ Systems/DL/Log/;
mirror -r --no-perms -I sysErrorPrev.log . $4;
mirror -r --no-perms -I sysError.log . $4 && glob --exist sysError.lo[g] || mget sysError.log -O $4"