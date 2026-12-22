#!/bin/bash
# Fetch a Philips CV daily export: SaveDevData/<daily>/Event.zip -> $5/<daily>/Event.zip.
# Args: $1 host, $2 user, $3 password, $4 daily folder name, $5 local system folder.
#
# Staged download (CV-1b, port of PROD 1c71e97): the download goes to a private
# staging folder NEXT TO the daily folder ($5/.incoming.<daily>.<pid>), and only
# a finished, non-empty download is moved in as Event.zip (an atomic rename). A
# failed or cut transfer (timeout 290 included) leaves nothing at
# $5/<daily>/Event.zip -- a valid-looking prefix is never unzipped as the
# export -- never touches the daily folder (whose mtime hhm_rpp_philips's 48 h
# rule reads), and is fetched again by a later run. The lftp command, exit
# status and stderr on failure are as before, so exec-phil_cv_data_grab.js
# classifies the outcome as before. Staging left by a killed run (SIGKILL skips
# the trap) is removed once it is over 2 h old.

# BOMB SCRIPT FOR UNDEFINED VAR OR ERR DURING EXECUTION
set -ue
[ ! -d "$5" ] && mkdir $5
[ ! -d "$5/$4" ] && mkdir $5/$4
INC="$5/.incoming.$4.$$"
find "$5" -maxdepth 1 -name '.incoming.*' -mmin +120 -exec rm -rf {} + 2>/dev/null || true
rm -rf "$INC"
mkdir "$INC"
trap 'rm -rf "$INC"' EXIT
timeout 290 lftp -c "set sftp:connect-program 'ssh -oCompression=yes -oConnectTimeout=10 -oServerAliveInterval=10 -oServerAliveCountMax=6 -oKexAlgorithms=+diffie-hellman-group1-sha1 -oHostKeyAlgorithms=+ssh-rsa -oPubkeyAcceptedAlgorithms=+ssh-rsa -oStrictHostKeyChecking=accept-new'; set net:timeout 10; set net:reconnect-interval-base 5; set net:max-retries 1; set net:persist-retries 0; set cmd:fail-exit yes; set xfer:clobber true; open sftp://$2:$3@$1;
cd /cygdrive/c/ftproot/SaveDevData/$4;
mget Event.zip -O $INC;
quit"

[ -s "$INC/Event.zip" ] || { echo "phil_cv: downloaded Event.zip is missing or empty; nothing published" >&2; exit 1; }
mv -f "$INC/Event.zip" "$5/$4/Event.zip"
