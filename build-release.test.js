// build-release.test.js — build-release.sh's running-job guard and
// mountpoint-safe wipe. No root, no real docker: the script's functions are
// SOURCED with SUDO="" and DOCKER pointed at a fake. (Ships with the release
// like the other *.test.js files; harmless.)
// Run from the repo root:  node --test build-release.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");
const { spawnSync, spawn } = require("child_process");

const SCRIPT = nodePath.join(__dirname, "build-release.sh");
const tmpDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), "reltest-"));

// A fake `docker`: `ps -q` prints ids, `inspect` prints the given lines.
const fakeDocker = (dir, inspectLines, { fail = false } = {}) => {
  const p = nodePath.join(dir, "fake-docker");
  const body = fail
    ? "exit 1"
    : `case "$1" in
  ps) printf 'id1\\nid2\\n' ;;
  inspect) cat <<'EOF'
${inspectLines.join("\n")}
EOF
  ;;
  *) exit 1 ;;
esac`;
  fs.writeFileSync(p, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return p;
};

// Source the script (definitions only) and run `snippet` after it.
const sourced = (snippet, env = {}) =>
  spawnSync("bash", ["-c", `source "${SCRIPT}"\n${snippet}`], {
    encoding: "utf8",
    env: { ...process.env, SUDO: "", ...env },
  });

test("sourcing defines the functions and runs nothing", () => {
  const r = sourced("type -t containers_using_dir hold_job_locks wipe_dest_keep_mountpoints");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "function\nfunction\nfunction\n");
});

test("containers_using_dir: names containers mounting DEST or anything under it", () => {
  const dir = tmpDir();
  const docker = fakeDocker(dir, [
    "/data_acquisition-app_tools-run-1\tdata-acqu:svc\t/opt/apps/data_acquisition\t/opt/resources/acqu_files",
    "/other\tfoo:1\t/opt/apps/data_acquisition_old\t/srv", // prefix trap: not under DEST
    "/logs-only\tbar:2\t/opt/apps/data_acquisition/utils/logger/logs",
    "/unrelated\tbaz:3\t/home/x",
  ]);
  const r = sourced('containers_using_dir /opt/apps/data_acquisition/', { DOCKER: docker });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    "data_acquisition-app_tools-run-1 (data-acqu:svc)\nlogs-only (bar:2)\n"
  );
});

test("containers_using_dir: returns 2 when docker cannot be queried", () => {
  const dir = tmpDir();
  const docker = fakeDocker(dir, [], { fail: true });
  const r = sourced(`containers_using_dir /opt/apps/x || echo "rc=$?"`, { DOCKER: docker });
  assert.match(r.stdout, /rc=2/);
});

test("hold_job_locks: reports busy locks and HOLDS the free ones in this shell", async () => {
  const dir = tmpDir();
  const busy = nodePath.join(dir, "app.busy.lock");
  const free = nodePath.join(dir, "app.free.lock");
  fs.writeFileSync(busy, "");
  fs.writeFileSync(free, "");
  // A "running job" holding the busy lock.
  const holder = spawn("flock", [busy, "sleep", "10"], { stdio: "ignore" });
  try {
    await new Promise((res) => setTimeout(res, 300));
    const r = sourced(`
hold_job_locks "${dir}/app.*.lock"
printf 'busy=%s\\n' "\${BUSY_LOCKS[@]}"
echo "held=\${#JOB_LOCK_FDS[@]}"
# A cron job starting now must be refused the free lock (we hold it):
flock -n "${free}" true && echo "free-lock-available" || echo "free-lock-held"`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`busy=${busy}\n`));
    assert.match(r.stdout, /held=1\n/);
    assert.match(r.stdout, /free-lock-held/);
  } finally {
    holder.kill();
  }
  // After the shell exits the lock is released again.
  assert.equal(spawnSync("flock", ["-n", free, "true"]).status, 0);
});

test("wipe_dest_keep_mountpoints: keeps node_modules and mountpoint dirs (same inode), empties them, removes the rest", () => {
  const dest = tmpDir();
  const mk = (rel, content) => {
    const p = nodePath.join(dest, rel);
    fs.mkdirSync(nodePath.dirname(p), { recursive: true });
    if (content !== undefined) fs.writeFileSync(p, content);
    else fs.mkdirSync(p, { recursive: true });
  };
  mk("node_modules/pkg/index.js", "x");
  mk("files/SME00001/stray.log", "380MB of stray writes");
  mk("utils/logger/logs/old-run.json", "{}");
  mk("utils/logger/log.js", "old code");
  mk("utils/db/pg-pool.js", "old code");
  mk("read/sh/GE/ge.sh", "old");
  mk(".env", "APP_NAME=x");
  fs.symlinkSync("/etc", nodePath.join(dest, "link"));
  const ino = (rel) => fs.statSync(nodePath.join(dest, rel)).ino;
  const before = { files: ino("files"), logs: ino("utils/logger/logs"), utils: ino("utils") };

  const r = sourced(`wipe_dest_keep_mountpoints "${dest}" files utils/logger/logs`);
  assert.equal(r.status, 0, r.stderr);

  const exists = (rel) => fs.existsSync(nodePath.join(dest, rel));
  assert.ok(exists("node_modules/pkg/index.js"));
  // Mountpoints (and their parents) are the SAME directories, now empty.
  assert.equal(ino("files"), before.files);
  assert.equal(ino("utils/logger/logs"), before.logs);
  assert.equal(ino("utils"), before.utils);
  assert.deepEqual(fs.readdirSync(nodePath.join(dest, "files")), []);
  assert.deepEqual(fs.readdirSync(nodePath.join(dest, "utils/logger/logs")), []);
  assert.deepEqual(fs.readdirSync(nodePath.join(dest, "utils")), ["logger"]);
  assert.deepEqual(fs.readdirSync(nodePath.join(dest, "utils/logger")), ["logs"]);
  for (const gone of ["read", ".env", "link", "utils/db"]) assert.ok(!exists(gone), gone);
});

test("wipe_dest_keep_mountpoints: creates a missing mountpoint dir", () => {
  const dest = tmpDir();
  const r = sourced(`wipe_dest_keep_mountpoints "${dest}" files utils/logger/logs`);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(nodePath.join(dest, "files")).isDirectory());
  assert.ok(fs.statSync(nodePath.join(dest, "utils/logger/logs")).isDirectory());
});

// End to end: the real script, in a clean throwaway repo, refuses before it
// touches DEST (it would need root past the guard; it never gets there).
test("build-release.sh refuses while a container uses DEST, naming it", () => {
  const repo = tmpDir();
  const app = `reltest${process.pid}`;
  fs.copyFileSync(SCRIPT, nodePath.join(repo, "build-release.sh"));
  fs.writeFileSync(nodePath.join(repo, ".env"), `APP_NAME=${app}\n`);
  fs.writeFileSync(nodePath.join(repo, ".gitignore"), ".env\n");
  const git = (...a) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "t");
  const docker = fakeDocker(repo, [
    `/${app}-app_tools-run-9\tdata-acqu:svc\t/opt/apps/${app}`,
  ]);
  fs.writeFileSync(nodePath.join(repo, ".git/info/exclude"), "fake-docker\n");

  const r = spawnSync("bash", [nodePath.join(repo, "build-release.sh")], {
    encoding: "utf8",
    env: { ...process.env, DOCKER: docker, SUDO: "" },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`Running containers using /opt/apps/${app}:\\n    ${app}-app_tools-run-9 \\(data-acqu:svc\\)`));
  assert.match(r.stdout, /refusing to release/);
  assert.match(r.stdout, /--allow-running/);
  assert.ok(!fs.existsSync(`/opt/apps/${app}`), "DEST must not be touched");
});
