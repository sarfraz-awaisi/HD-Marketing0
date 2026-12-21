import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  utimes,
  access,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
// New stand-in tools are scanned by macOS on first run, which can take seconds.
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });
import { runnerScript } from "../../scripts/mac-backup-runner.mjs";

// The runner is a Mac script (its date and ps options are the Mac's), so
// these run on a Mac only, not on GitHub's Linux machines.
const onMac = it.skipIf(process.platform !== "darwin");

// 2026-12-03 21:30 in Karachi (UTC+5, no daylight saving) = 16:30 UTC.
const CUTOFF = Date.UTC(2026, 11, 3, 16, 30) / 1000;
let root, dir, script;
const exists = (p) =>
  access(p).then(
    () => true,
    () => false,
  );
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "hd-runner-"));
  dir = join(root, "home", ".hd-crm");
  const tools = join(root, "tools");
  await mkdir(join(dir, "bin"), { recursive: true });
  await mkdir(tools);
  await writeFile(
    join(dir, "backup.env"),
    "SUPABASE_URL=http://fixture.invalid\n",
  );
  const tool = (name, body) =>
    writeFile(join(tools, name), "#!/bin/bash\n" + body + "\n", {
      mode: 0o700,
    });
  // Stand-in node: records the part, then succeeds or fails as told
  // (ok, fail, or failN = fail the first N attempts).
  await tool(
    "node",
    `part=$(basename "\${@: -1}"); echo "$part" >> "${root}/calls"
n=$(grep -c "^$part$" "${root}/calls")
[ "$part" = backup.mjs ] && want="\${FAKE_DB:-ok}" || want="\${FAKE_FILES:-ok}"
[ "$want" = ok ] && exit 0; [ "$want" = fail ] && exit 3
[ "$n" -le "\${want#fail}" ] && exit 3 || exit 0`,
  );
  await tool("curl", "exit 0");
  await tool(
    "date",
    `if [ -n "\${FAKE_NOW:-}" ] && [ "\${1:0:1}" = "+" ]; then exec /bin/date -r "$FAKE_NOW" "$@"; fi
exec /bin/date "$@"`,
  );
  await tool(
    "caffeinate",
    `echo "start $*" >> "${root}/caf"; trap 'echo ended >> "${root}/caf"; exit 0' TERM
while kill -0 "\${@: -1}" 2>/dev/null; do sleep 0.05; done; echo ended >> "${root}/caf"`,
  );
  script = join(root, "run-backup.sh");
  await writeFile(
    script,
    runnerScript({
      node: join(tools, "node"),
      toolDirs: [tools, "/usr/bin", "/bin"],
      at: "21:30",
      caffeinate: join(tools, "caffeinate"),
      pause: 0,
      healthPause: 0,
    }),
    { mode: 0o700 },
  );
});
afterEach(() => rm(root, { recursive: true, force: true }));
const mark = (part, at) =>
  writeFile(join(dir, `last-${part}-success`), String(at) + "\n");
const read = (name) => readFile(join(root, name), "utf8").catch(() => "");
const marker = (part) =>
  readFile(join(dir, `last-${part}-success`), "utf8").catch(() => "");
function run(now, extra = {}) {
  return spawnSync("/bin/bash", [script], {
    env: {
      HOME: join(root, "home"),
      TZ: "Asia/Karachi",
      FAKE_NOW: String(now),
      ...extra,
    },
    encoding: "utf8",
  });
}
async function cafEnded() {
  for (let i = 0; i < 40 && !(await read("caf")).includes("ended"); i++)
    await new Promise((r) => setTimeout(r, 50));
  return read("caf");
}

onMac(
  "runs both parts after 21:30, records success and releases lock and sleep assertion",
  async () => {
    await mark("database", CUTOFF - 86400 + 60);
    await mark("files", CUTOFF - 86400 + 60);
    const r = run(CUTOFF + 60);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      "== 2026-12-03 21:31:00 HD Marketing CRM backup",
    );
    expect((await read("calls")).trim().split("\n")).toEqual([
      "backup.mjs",
      "backup-files.mjs",
    ]);
    expect((await marker("database")).trim()).toBe(String(CUTOFF + 60));
    expect((await marker("files")).trim()).toBe(String(CUTOFF + 60));
    const caf = await cafEnded();
    expect(caf).toMatch(/^start -i -s -w \d+\n/);
    expect(caf).toContain("ended");
    expect(await exists(join(dir, "run.lock"))).toBe(false);
  },
);

onMac(
  "logs each failed attempt, keeps no database success, still runs files (partial)",
  async () => {
    const r = run(CUTOFF + 60, { FAKE_DB: "fail" });
    expect(r.status).toBe(1);
    for (const k of [1, 2, 3])
      expect(r.stdout).toContain(
        `database backup attempt ${k} of 3 failed (exit 3).`,
      );
    expect((await read("calls")).trim().split("\n")).toEqual([
      "backup.mjs",
      "backup.mjs",
      "backup.mjs",
      "backup-files.mjs",
    ]);
    expect(await marker("database")).toBe("");
    expect((await marker("files")).trim()).toBe(String(CUTOFF + 60));
    expect(await cafEnded()).toContain("ended");
    expect(await exists(join(dir, "run.lock"))).toBe(false);
  },
);

onMac("retries and succeeds on a later attempt", async () => {
  const r = run(CUTOFF + 60, { FAKE_DB: "fail1" });
  expect(r.status).toBe(0);
  expect((await read("calls")).match(/^backup\.mjs$/gm)).toHaveLength(2);
  expect((await marker("database")).trim()).toBe(String(CUTOFF + 60));
});

onMac(
  "does not repeat a full backup completed shortly before 21:30 (no duplicate run)",
  async () => {
    await mark("database", CUTOFF - 25 * 60);
    await mark("files", CUTOFF - 25 * 60);
    const r = run(CUTOFF + 60);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(await read("calls")).toBe("");
    expect(await read("caf")).toBe("");
  },
);

onMac("runs only the part that has not succeeded for the day", async () => {
  await mark("database", CUTOFF - 25 * 60);
  await mark("files", CUTOFF - 86400 + 60);
  expect(run(CUTOFF + 60).status).toBe(0);
  expect((await read("calls")).trim()).toBe("backup-files.mjs");
});

onMac(
  "treats the three-hour window and the 21:30 boundary exactly",
  async () => {
    await mark("database", CUTOFF - 10800);
    await mark("files", CUTOFF - 10801);
    run(CUTOFF + 60);
    expect((await read("calls")).trim()).toBe("backup-files.mjs");
    await rm(join(root, "calls"));
    await mark("database", CUTOFF - 86400 + 60);
    await mark("files", CUTOFF - 86400 + 60);
    expect(run(CUTOFF - 1).stdout).toBe(""); // 21:29:59: yesterday's backup still counts
    expect(await read("calls")).toBe("");
    run(CUTOFF); // 21:30:00: due
    expect((await read("calls")).trim().split("\n")).toHaveLength(2);
  },
);

onMac(
  "catches up when the last success is over 24 hours old, before 21:30",
  async () => {
    await mark("database", CUTOFF - 86400 - 7200);
    await mark("files", CUTOFF - 86400 - 7200);
    expect(run(CUTOFF - 7200 + 60).status).toBe(0);
    expect((await read("calls")).trim().split("\n")).toHaveLength(2);
  },
);

onMac(
  "never mistakes a damaged or future success record for a backup",
  async () => {
    await writeFile(join(dir, "last-database-success"), "partial\n");
    await mark("files", CUTOFF + 999999);
    run(CUTOFF + 60);
    expect((await read("calls")).trim().split("\n")).toEqual([
      "backup.mjs",
      "backup-files.mjs",
    ]);
  },
);

onMac(
  "respects a fresh lock, replaces a stale one, and forces a run when asked",
  async () => {
    await mkdir(join(dir, "run.lock"));
    expect(run(CUTOFF + 60).status).toBe(0);
    expect(await read("calls")).toBe("");
    const old = new Date(Date.now() - 4 * 3600000);
    await utimes(join(dir, "run.lock"), old, old);
    run(CUTOFF + 60);
    expect((await read("calls")).trim().split("\n")).toHaveLength(2);
    expect(await exists(join(dir, "run.lock"))).toBe(false);
    await rm(join(root, "calls"));
    run(CUTOFF + 120, { HD_CRM_BACKUP_FORCE: "1" });
    expect((await read("calls")).trim().split("\n")).toHaveLength(2);
  },
);

onMac(
  "never replaces an old lock whose backup process is still running",
  async () => {
    const { spawn } = await import("node:child_process");
    const holder = spawn("/bin/sleep", ["30"]);
    const started = spawnSync(
      "/bin/ps",
      ["-o", "lstart=", "-p", String(holder.pid)],
      { encoding: "utf8" },
    )
      .stdout.replace(/ +/g, " ")
      .trim();
    await mkdir(join(dir, "run.lock"));
    await writeFile(
      join(dir, "run.lock", "holder"),
      `${holder.pid} ${started}\n`,
    );
    const old = new Date(Date.now() - 4 * 3600000);
    await utimes(join(dir, "run.lock"), old, old);
    expect(run(CUTOFF + 60).status).toBe(0);
    expect(await read("calls")).toBe("");
    expect(await exists(join(dir, "run.lock", "holder"))).toBe(true);
    holder.kill();
    await new Promise((r) => holder.once("exit", r));
    run(CUTOFF + 60); // holder gone: the stale lock is replaced
    expect((await read("calls")).trim().split("\n")).toHaveLength(2);
    expect(await exists(join(dir, "run.lock"))).toBe(false);
  },
);
