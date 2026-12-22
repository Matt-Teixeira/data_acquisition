#!/usr/bin/env bash
# Philips CT post-processing: convert Logger.mdb to the legacy .output exports and the complete
# .csv exports. Called by exec-hhm_postprocess.js after a successful phil_ct_data_grab_*.sh run.
# Shared by all 4 phil_ct_data_grab variants (phil_ct_data_grab_3.sh renames its scp target to
# Logger.mdb so this script can be uniform). Export half of PROD's PCT-C collector (aca5b3d,
# 00e94e1, aa68ceb).
#
# Usage: phil_ct_convert.sh DEST_DIR
# Reads:  DEST_DIR/Logger.mdb (a hard-link snapshot: a grab that replaces it meanwhile does not
#         change what this run reads)
# Writes, all or nothing before publishing, each file replaced atomically (staged in a private
# DEST_DIR/.convert.XXXXXX, then mv -T on the same filesystem), mode 0644 whatever the umask:
#   EALInfo.output, Events.output  legacy exports read by hhm_rpp_philips. Same commands as
#                                  before (each step now checked), so the bytes are unchanged.
#   EALInfo.csv, Events.csv        complete exports (PCT-C): every row of each table, in table
#                                  order, header first; mdb-export -e escapes \n \r \t \\ inside
#                                  fields, so one physical line per row; quotes doubled; BLOB
#                                  stripped; datetimes YYYY-MM-DD HH:MM:SS (device local); NUL
#                                  removed. A table missing from the database (not seen on the
#                                  grab_1 scanners) is noted on stderr and its .csv not written;
#                                  the legacy exports are still published.
#
# Exit status (exec-hhm_postprocess.js logs a nonzero one as postprocess_fail):
#   0  success.
#   75 another conversion of this system still holds the lock: skipped, nothing changed.
#   1  any failure: "phil_ct: ..." on stderr. Before publishing: nothing changed. During
#      publishing: the message names the file that failed and says the set is partly updated.
#   2  usage.

dest=$1

if [ -z "$dest" ] || [ "$dest" = "/" ]; then
  echo "Usage: $0 DEST_DIR" >&2
  exit 2
fi

if [ ! -f "$dest/Logger.mdb" ]; then
  echo "Logger.mdb not found in $dest" >&2
  exit 1
fi

exec 9>"$dest/.convert.lock" || { echo "phil_ct: cannot open convert lock file" >&2; exit 1; }
flock -n -E 75 9
lock_rc=$?
if [ $lock_rc -eq 75 ]; then
  echo "phil_ct: previous conversion of this system still running; skipped" >&2
  exit 75
elif [ $lock_rc -ne 0 ]; then
  echo "phil_ct: flock failed (status $lock_rc)" >&2
  exit 1
fi

# Holding the lock means no earlier conversion is alive, so leftover staging is safe to remove.
rm -rf "$dest"/.convert.??????
inc=$(mktemp -d "$dest/.convert.XXXXXX") || { echo "phil_ct: cannot create staging directory" >&2; exit 1; }
trap 'rm -rf "$inc"' EXIT

fail() {
  echo "phil_ct: $1 failed; previous outputs kept" >&2
  exit 1
}

mdb="$inc/Logger.mdb"
ln "$dest/Logger.mdb" "$mdb" 2>/dev/null || cp "$dest/Logger.mdb" "$mdb" || fail "snapshot of Logger.mdb"
if [ ! -s "$mdb" ]; then
  echo "phil_ct: Logger.mdb is empty; previous outputs kept" >&2
  exit 1
fi
# as before: the database itself is world-readable (grab_1 already publishes it 0644)
chmod +0644 "$dest/Logger.mdb" 2>/dev/null

# { LEGACY EXPORTS: the same commands as before, one checked step at a time.
mdb-tables "$mdb" >"$inc/tables.txt" || fail "mdb-tables"
sed 's/ /\n/g' "$inc/tables.txt" >"$inc/tables.lines" || fail "mdb-tables (split)"
EALINFO_TABLEVAR=$(sed -n 1p "$inc/tables.lines") || fail "mdb-tables (table names)"
EVENTS_TABLEVAR=$(sed -n 2p "$inc/tables.lines") || fail "mdb-tables (table names)"
[ -n "$EALINFO_TABLEVAR" ] && [ -n "$EVENTS_TABLEVAR" ] || fail "mdb-tables (table names)"

# Each raw export is made when its table is processed and removed as soon as it has been read.
mdb-export "$mdb" "$EVENTS_TABLEVAR" >"$inc/events.raw" || fail "mdb-export $EVENTS_TABLEVAR (legacy)"

# Events, in order: REMOVE ALL NON-ALPHANUMERIC CHARACTERS, KEEP THOSE IN SINGLE QUOTES;
# REORDER COLUMNS; SORT REORDERED COLUMNS; REMOVE ALL NON-COMPLIANT ROWS
echo "Type,Level,Module,TStampNum,DataTime,Msg,EAL,BLOB,EventTime" >"$inc/Events.output" || fail "Events.output header"
tr -cd [:alnum:]'\n''\ ''"'',''['']'':''\-''_''.''/''=' <"$inc/events.raw" >"$inc/ev.1" || fail "Events legacy tr"
rm -f "$inc/events.raw"
awk -v FS="," '{print $9, $1, $2, $3, $4, $5, $6, $7, $8}' "$inc/ev.1" >"$inc/ev.2" || fail "Events legacy awk"
rm -f "$inc/ev.1"
sort "$inc/ev.2" >"$inc/ev.3" || fail "Events legacy sort"
rm -f "$inc/ev.2"
sed -n -e "/^\"[0-9][0-9]\/.*/p" "$inc/ev.3" >>"$inc/Events.output" || fail "Events legacy sed"
rm -f "$inc/ev.3"

mdb-export "$mdb" "$EALINFO_TABLEVAR" >"$inc/ealinfo.raw" || fail "mdb-export $EALINFO_TABLEVAR (legacy)"
echo "DTime,Controller,DataType,LogNumber,TmStamp,ERR_TYPE,ErrNum,vxwErrNo,File,Line,Param1,Param2,Info,EalTime" >"$inc/EALInfo.output" || fail "EALInfo.output header"
tail -n +2 "$inc/ealinfo.raw" >"$inc/eal.1" || fail "EALInfo legacy tail"
rm -f "$inc/ealinfo.raw"
sort "$inc/eal.1" >"$inc/eal.2" || fail "EALInfo legacy sort"
rm -f "$inc/eal.1"
awk 'NF > 2' "$inc/eal.2" >>"$inc/EALInfo.output" || fail "EALInfo legacy awk"
rm -f "$inc/eal.2"

# { COMPLETE EXPORTS (PCT-C)
outputs="EALInfo.output Events.output"
for t in EALInfo Events; do
  if ! grep -qx "$t" "$inc/tables.lines"; then
    echo "phil_ct: table $t not in Logger.mdb; $t.csv not written" >&2
    continue
  fi
  mdb-export -e -b strip -T '%Y-%m-%d %H:%M:%S' "$mdb" "$t" >"$inc/$t.csv.raw" || fail "mdb-export $t (csv)"
  tr -d '\000' <"$inc/$t.csv.raw" >"$inc/$t.csv" || fail "tr $t.csv"
  rm -f "$inc/$t.csv.raw"
  outputs="$outputs $t.csv"
done

for f in $outputs; do chmod 0644 "$inc/$f" || fail "chmod"; done

# { PUBLISH. From here a failure is partial.
published=""
for f in $outputs; do
  if ! mv -fT "$inc/$f" "$dest/$f"; then
    echo "phil_ct: publish $f failed; outputs partly updated (already published:${published:- none})" >&2
    exit 1
  fi
  published="$published $f"
done

exit 0
