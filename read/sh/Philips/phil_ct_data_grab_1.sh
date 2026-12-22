#!/usr/bin/env bash
# Philips CT (Brilliance / Ingenuity) — pull phase only: download D:\Data_Logger\Logger.mdb.
# The mdb-export conversion is phil_ct_convert.sh, run by exec-hhm_postprocess after a
# successful pull (S7 split). Ported from PROD's PCT-C collector (aca5b3d, 00e94e1, aa68ceb),
# with its export half moved into phil_ct_convert.sh.
# Args: $1 host, $2 user, $3 password, $4 local system directory.
#
# Outputs in $4, each replaced atomically (staged in a private $4/.incoming.XXXXXX, then mv -T
# on the same filesystem), mode 0644 whatever the umask:
#   Logger.mdb      the downloaded database. Replaced only by a complete, non-empty download;
#                   otherwise the previous one is kept.
#   Data_Logger.ls  listing of D:\Data_Logger\ (does the scanner keep the old Logger.mdb when it
#                   starts a new one?). Best effort and silent: its own session after publishing,
#                   installed only if the session succeeded. Attempted at most once a day (by
#                   attempt time), and when the database shrank (a possible reset): then retried at
#                   most hourly until a listing succeeds.
#
# Deadlines: each lftp session runs under timeout -k, which signals the whole process group (lftp
# and its ssh child) and kills it after a grace period; when a session ends, anything left in its
# process group is killed too, so nothing from a session can outlive it or keep the lock.
# Defaults: download 240 s, listing 120 s, grace 15 s (worst case ~390 s, inside the runner's
# 840 s wrap). PHIL_CT_DL_TIMEOUT / PHIL_CT_LIST_TIMEOUT / PHIL_CT_KILL_GRACE override them with
# whole seconds from 1 to 86400; anything else (0 included) falls back to the default.
#
# Exit status and stderr (read/exec-hhm_data_grab.js classifies them):
#   0  success, stderr empty.
#   1  download failed or hit its deadline: "Connection timed out", nothing changed (as before).
#   75 another grab of this system still holds the lock: "phil_ct: ... skipped", nothing changed.
#      Nonzero on purpose: the runner does not record a successful acquisition or post-process.
#   1  any other failure: "phil_ct: ..." on stderr, nothing changed.

# whole seconds, 1..86400 (leading zeros allowed, read as decimal); otherwise the default
num() {
    case "$1" in ''|*[!0-9]*) echo "$2"; return ;; esac
    [ ${#1} -le 6 ] || { echo "$2"; return; }
    n=$(expr "$1" + 0)
    if [ "$n" -ge 1 ] && [ "$n" -le 86400 ]; then echo "$n"; else echo "$2"; fi
}

# Run one lftp session under timeout as a background job, wait for it, then kill whatever is left
# in its process group (GNU timeout leads its own group unless --foreground). Returns the
# session's status. $1 = limit (s), $2 = lftp command string.
# The body is a subshell: a separate supervising process that keeps waiting and cleaning up even
# if this collector shell is killed, and that holds the lock (fd 9) until its cleanup is done.
session() (
    timeout -k "$kill_grace" "$1" lftp -c "$2" &
    sess_pid=$!
    wait "$sess_pid"
    sess_rc=$?
    kill -s KILL -- "-$sess_pid" 2>/dev/null
    exit $sess_rc
)
dl_timeout=$(num "$PHIL_CT_DL_TIMEOUT" 240)
list_timeout=$(num "$PHIL_CT_LIST_TIMEOUT" 120)
kill_grace=$(num "$PHIL_CT_KILL_GRACE" 15)

if [ -z "$4" ] || [ "$4" = "/" ]; then
    echo "phil_ct: no system directory given" >&2
    exit 1
fi
[ ! -d "$4" ] && mkdir "$4"

# One grab per system at a time. Every process this script starts inherits fd 9, including lftp
# and its ssh child, so the lock stays held while any writer of this grab is alive, even if this
# shell is killed. flock -E 75: status 75 means the lock is taken; any other nonzero is an error.
exec 9>"$4/.grab.lock" || { echo "phil_ct: cannot open lock file" >&2; exit 1; }
flock -n -E 75 9
lock_rc=$?
if [ $lock_rc -eq 75 ]; then
    echo "phil_ct: previous grab of this system still running; skipped" >&2
    exit 75
elif [ $lock_rc -ne 0 ]; then
    echo "phil_ct: flock failed (status $lock_rc)" >&2
    exit 1
fi

# Holding the lock means no earlier grab's writer is alive, so leftover staging is safe to remove.
rm -rf "$4"/.incoming "$4"/.incoming.*
inc=$(mktemp -d "$4/.incoming.XXXXXX") || { echo "phil_ct: cannot create staging directory" >&2; exit 1; }
trap 'rm -rf "$inc"' EXIT

LFTP_SET="set net:timeout 10; set ftp:ssl-allow off; set net:reconnect-interval-base 5; set net:max-retries 1; set net:persist-retries 0; set cmd:fail-exit yes; set sftp:connect-program 'ssh -oCompression=yes -oConnectTimeout=10 -oServerAliveInterval=10 -oServerAliveCountMax=6 -oKexAlgorithms=diffie-hellman-group14-sha1 -oHostKeyAlgorithms=+ssh-rsa'"

session "$dl_timeout" "$LFTP_SET; set xfer:clobber true; open sftp://$2:$3@$1;
cd /cygdrive/d/Data_Logger/;
mget Logger.mdb -O $inc; exit"

if [ $? -ne 0 ]; then
    echo "Connection timed out" >&2
    exit 1
fi

mdb="$inc/Logger.mdb"
if [ ! -s "$mdb" ]; then
    echo "phil_ct: downloaded Logger.mdb is empty; previous Logger.mdb kept" >&2
    exit 1
fi
chmod 0644 "$mdb" || { echo "phil_ct: chmod failed; previous Logger.mdb kept" >&2; exit 1; }

prev_size=$(stat -c %s "$4/Logger.mdb" 2>/dev/null || echo 0)
new_size=$(stat -c %s "$mdb")
if ! mv -fT "$mdb" "$4/Logger.mdb"; then
    echo "phil_ct: publish Logger.mdb failed; previous Logger.mdb kept" >&2
    exit 1
fi

# { LISTING (best effort, silent, isolated): runs in a subshell, so nothing it does (a failed
# state-file update included) can reach stderr, the exit status, or the published database.
# Throttled by the time of the last attempt, not of the last success: if that time can't be
# recorded, no attempt is made. A shrunk database (a possible reset) sets a pending flag: attempt
# now, then at most hourly until a listing succeeds.
(
    attempt="$4/.listing.attempt"
    pending="$4/.listing.reset_pending"
    shrank=0
    [ "$new_size" -lt "$prev_size" ] && shrank=1 && touch "$pending"
    due=0
    { [ ! -e "$attempt" ] || [ -n "$(find "$attempt" -mmin +1440)" ]; } && due=1
    [ $shrank = 1 ] && due=1
    [ -e "$pending" ] && [ -n "$(find "$attempt" -mmin +60)" ] && due=1
    [ $due = 1 ] || exit 0
    touch "$attempt" || exit 0
    if session "$list_timeout" "$LFTP_SET; open sftp://$2:$3@$1;
cd /cygdrive/d/Data_Logger/ && cls -l > $inc/Data_Logger.ls" &&
        [ -s "$inc/Data_Logger.ls" ] &&
        chmod 0644 "$inc/Data_Logger.ls" &&
        mv -fT "$inc/Data_Logger.ls" "$4/Data_Logger.ls"; then
        rm -f "$pending"
    fi
) >/dev/null 2>&1

exit 0
