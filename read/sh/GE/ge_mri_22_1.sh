#!/bin/bash
# SEC-004: the password arrives via SSHPASS (sshpass -e), never on the command
# line, where it was readable in /proc/*/cmdline for the life of the transfer
# and was embedded in node's execFile rejection message. $3 remains a
# positional placeholder until every family is converted.
: "${SSHPASS:?SSHPASS must be set by the caller}"

mkdir -p "$4"

# BUG-023: sshpass is SILENT on its own failures, so the only stderr the caller
# sees is ssh's benign "Permanently added" warning -- which used to get
# classified as a host-key problem whatever the real cause was. Translate
# sshpass's exit codes into text the classifier recognises.
# sshpass(1): 5 = invalid/incorrect password, 6 = host public key is unknown.
explain_sshpass_rc() {
  case "$1" in
    5) echo "sshpass: incorrect password (exit 5)" >&2 ;;
    6) echo "sshpass: host public key is unknown (exit 6)" >&2 ;;
  esac
}

SSH_OPTS="
  -o StrictHostKeyChecking=accept-new \
  -o KexAlgorithms=+diffie-hellman-group14-sha1  \
  -o HostKeyAlgorithms=+ssh-rsa \
  -o PubkeyAcceptedAlgorithms=+ssh-rsa \
  -o Compression=yes \
  -o ConnectTimeout=10 \
  -o ServerAliveInterval=10 \
  -o ServerAliveCountMax=6
"

# rsync, not scp (2026-12-11): the box has rsync 3.0.6, and gesys*.log is a
# ~60 MB log that grows in place. scp re-copied all of it every run; rsync's
# default delta transfer sends nothing for an unchanged file and only the new
# tail (plus block checksums) for a grown one. A rotated/rewritten file is
# still handled correctly -- deliberately NOT --append/--append-verify, which
# would SKIP a file that rotated to a smaller size and keep the stale copy.
# -t keeps the remote mtime, so the local mtime changes only when the file
# does (hhm_rpp_ge's isFileModified compares mtime for equality).
#
# The rsh command is "ssh $(echo $SSH_OPTS)": rsync splits -e on spaces only,
# so SSH_OPTS's newlines are collapsed first.
#
# No remote-shell glob: the box's login shell is csh, which refuses to run
# ANY command when a glob matches nothing ("No match."), so rsync would just
# see the connection close -- classified as a CONNECTION error (offline).
# Instead the directory is listed with rsync's own filters (same on csh/sh),
# and --stats (kept off stdout) tells us whether any gesys*.log was listed.
# None -> say so in rsync's missing-source wording, which classifies as
# rsync_source_missing (file problem, connection_error false) -- the same
# meaning scp's "No match" (file_missing) had. -O: leave $4's own mtime alone.
#
# stderr is captured so rsync's own exit codes 5/6 (protocol start / log file)
# are not mistaken for sshpass's 5/6: rsync reports "(code N)" for its own.
errf="$(mktemp)"; statf="$(mktemp)"
trap 'rm -f "$errf" "$statf"' EXIT
timeout 240 sshpass -e rsync -e "ssh $(echo $SSH_OPTS)" -t -r -O --stats \
  --exclude='*/' --include='gesys*.log' --exclude='*' "$2@$1:/usr/g/service/log/" "$4/" >"$statf" 2>"$errf"
rc=$?
cat "$errf" >&2
if [ "$rc" -eq 0 ] && ! grep -Eq '^Number of files: .*reg: [1-9]' "$statf"; then
  echo 'rsync: [sender] link_stat "/usr/g/service/log/gesys*.log" failed: No such file or directory (2) [no gesys*.log listed; ge_mri_22_1.sh]' >&2
  exit 23
fi
grep -q "(code $rc)" "$errf" || explain_sshpass_rc "$rc"
exit "$rc"
