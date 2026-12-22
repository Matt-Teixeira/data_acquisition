#!/bin/bash
[ ! -d "$4" ] && mkdir $4

SSH_OPTS="
  -o StrictHostKeyChecking=accept-new \
  -o KexAlgorithms=+diffie-hellman-group1-sha1,diffie-hellman-group-exchange-sha256,diffie-hellman-group14-sha1,diffie-hellman-group14-sha256  \
  -o HostKeyAlgorithms=+ssh-rsa \
  -o PubkeyAcceptedAlgorithms=+ssh-rsa \
  -o Compression=yes \
  -o ConnectTimeout=10 \
  -o ServerAliveInterval=10 \
  -o ServerAliveCountMax=6
"

# Atomic publish (port of PROD a5713d9): scp writes a per-run temp file and
# only a completed transfer replaces sysError.log (a same-dir mv is an atomic
# rename), so hhm_rpp_ge never parses a half-written file -- before, a cut
# transfer (timeout 240 included) left a short sysError.log in place. The temp
# name is per run ($$): a scheduled run and an ip_reset retry of one system
# never move or delete each other's download. The trap removes it on any
# exit; leftovers of killed runs (> 2 h old) are swept. Exit status and
# stderr are scp's own, so the connection classifier sees what it saw before.
tmp="$4/.sysError.log.part.$$"
trap 'rm -f "$tmp"' EXIT
find "$4" -maxdepth 1 -name '.sysError.log.part*' -mmin +120 -delete 2>/dev/null
timeout 240 sshpass -p $3 scp $SSH_OPTS $2@$1:'/C/Program\ Files/GE\ Medical\ Systems/DL/Log/sysError.log' "$tmp"
rc=$?
if [ $rc -eq 0 ]; then
  mv -f "$tmp" "$4/sysError.log" || exit 1
fi
exit $rc
