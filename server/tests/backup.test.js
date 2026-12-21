import {
  mkdtemp,
  mkdir,
  writeFile,
  readdir,
  readFile,
  stat,
  utimes,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, it, expect } from "vitest";
import { databaseEnvironment, runBackup } from "../../deploy/backup.mjs";
let root, env;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "hd-backup-fixture-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  env = {
    PATH: bin + ":" + process.env.PATH,
    SUPABASE_DB_URL:
      "postgresql://fixture-user:private%24password@fixture.test:5432/postgres?sslmode=require",
    BACKUP_AGE_RECIPIENT: "age1fixture",
    BACKUP_DIR: join(root, "backups"),
  };
  const write = async (name, script) =>
    writeFile(join(bin, name), "#!" + process.execPath + "\n" + script, {
      mode: 0o700,
    });
  await write(
    "pg_dump",
    `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(join(root, "calls"))},JSON.stringify({name:'pg_dump',args:process.argv.slice(2),host:process.env.PGHOST})+'\\n');process.stdout.write('fixture-database-stream');`,
  );
  await write(
    "age",
    `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(join(root, "calls"))},JSON.stringify({name:'age',args:process.argv.slice(2),hasPassword:!!process.env.PGPASSWORD})+'\\n');process.stdout.write('FIXTURE-CIPHERTEXT:');process.stdin.pipe(process.stdout);`,
  );
  await write(
    "psql",
    `const fs=require('node:fs');let data='';process.stdin.on('data',x=>data+=x);process.stdin.on('end',()=>fs.appendFileSync(${JSON.stringify(join(root, "ledger"))},data));`,
  );
}, 15000);
afterEach(() => rm(root, { recursive: true, force: true }));
it("keeps credentials out of argv and rejects transaction/non-TLS connections", () => {
  const pg = databaseEnvironment(env);
  expect(pg.PGPASSWORD).toBe("private$password");
  expect(pg.PGHOST).toBe("fixture.test");
  for (const url of [
    "http://bad",
    "postgresql://a:b@host:6543/postgres?sslmode=require",
    "postgresql://a:b@host/db?sslmode=disable",
  ])
    expect(() =>
      databaseEnvironment({ ...env, SUPABASE_DB_URL: url }),
    ).toThrow();
}, 15000);
it("streams into ciphertext, atomically finalizes a private file and only then records success", async () => {
  const result = await runBackup(env);
  const files = await readdir(env.BACKUP_DIR);
  expect(files).toEqual([result.filename]);
  expect((await stat(join(env.BACKUP_DIR, result.filename))).mode & 0o777).toBe(
    0o600,
  );
  expect(
    await readFile(join(env.BACKUP_DIR, result.filename), "utf8"),
  ).toContain("FIXTURE-CIPHERTEXT");
  const calls = await readFile(join(root, "calls"), "utf8");
  expect(calls).not.toContain("private$password");
  expect(calls).toContain('"hasPassword":false');
  const ledger = await readFile(join(root, "ledger"), "utf8");
  expect(ledger).toContain(",true,");
  expect(ledger).not.toContain("private");
}, 15000);
it("removes partial output and never records success after dump/encryption failure", async () => {
  await writeFile(
    join(root, "bin", "pg_dump"),
    "#!" +
      process.execPath +
      "\nconsole.error('private-db-url');process.exit(1);",
    { mode: 0o700 },
  );
  await expect(runBackup(env)).rejects.toThrow("Backup failed");
  expect(await readdir(env.BACKUP_DIR)).toEqual([]);
  const ledger = await readFile(join(root, "ledger"), "utf8");
  expect(ledger).toContain(",false,");
  expect(ledger).not.toContain(",true,");
}, 15000);
it("keeps valid ciphertext and older backups if the ledger fails", async () => {
  await mkdir(env.BACKUP_DIR);
  const old = join(env.BACKUP_DIR, "hd-crm-old.dump.age");
  await writeFile(old, "old");
  await utimes(old, new Date(0), new Date(0));
  await writeFile(
    join(root, "bin", "psql"),
    "#!" + process.execPath + "\nprocess.exit(1);",
    { mode: 0o700 },
  );
  await expect(runBackup(env)).rejects.toThrow("Backup failed");
  expect((await readdir(env.BACKUP_DIR)).length).toBe(2);
  expect(await readFile(old, "utf8")).toBe("old");
}, 15000);
it("prunes only expired completed backup files after success, preserving symlinks/unrelated/recent files", async () => {
  await mkdir(env.BACKUP_DIR);
  for (const name of [
    "hd-crm-old.dump.age",
    "other.dump.age",
    "hd-crm-recent.dump.age",
  ])
    await writeFile(join(env.BACKUP_DIR, name), "fixture");
  for (const name of ["hd-crm-old.dump.age", "other.dump.age"])
    await utimes(join(env.BACKUP_DIR, name), new Date(0), new Date(0));
  await symlink(
    join(root, "outside"),
    join(env.BACKUP_DIR, "hd-crm-link.dump.age"),
  );
  await runBackup(env);
  const files = await readdir(env.BACKUP_DIR);
  expect(files).not.toContain("hd-crm-old.dump.age");
  expect(files).toEqual(
    expect.arrayContaining([
      "other.dump.age",
      "hd-crm-recent.dump.age",
      "hd-crm-link.dump.age",
    ]),
  );
}, 15000);

it("logs a short, safe reason when pg_dump fails, without credentials or data", async () => {
  env.SUPABASE_SERVICE_ROLE_KEY = "service-role-fixture-secret-123";
  await writeFile(
    join(root, "bin", "pg_dump"),
    "#!" +
      process.execPath +
      "\n" +
      `process.stdout.write('partial-dump');process.stderr.write('pg_dump: error: connection to server at "fixture.test" (10.1.2.3), port 5432 failed: FATAL:  password authentication failed for user "fixture-user"\\npg_dump: detail: Command was: COPY public.leads (name, phone) TO stdout; Customer Alice +923001234567\\nsee postgresql://fixture-user:private%24password@fixture.test:5432/postgres key=service-role-fixture-secret-123 private$password\\n');process.exit(1);`,
    { mode: 0o700 },
  );
  const { spawnSync } = await import("node:child_process");
  const cli = spawnSync(
    process.execPath,
    [join(process.cwd(), "..", "deploy", "backup.mjs")],
    {
      env,
      encoding: "utf8",
    },
  );
  expect(cli.status).toBe(1);
  expect(cli.stderr).toContain("Backup failed.");
  expect(cli.stderr).toMatch(
    /Backup failure detail \(\d{4}-\d\d-\d\dT[^,]+, after \d+ s, [\d.]+ MB compressed dump received, pg_dump exit 1\): /,
  );
  expect(cli.stderr).toContain("password authentication failed");
  for (const secret of [
    "private$password",
    "private%24password",
    "fixture-user",
    "fixture.test",
    "service-role-fixture-secret-123",
    "Customer Alice",
    "+923001234567",
    "postgresql://",
  ])
    expect(cli.stderr).not.toContain(secret);
  expect(await readdir(env.BACKUP_DIR)).toEqual([]);
  expect(await readFile(join(root, "ledger"), "utf8")).toContain(",false,");
}, 15000);

describe("history once a week (DATABASE_HISTORY=weekly)", () => {
  const DAY = 86400000;
  const skipped = [
    "--exclude-table-data=public.audit_log",
    "--exclude-table-data=crm_private.phone_reveals",
  ];
  const full = "hd-crm-20261201T000000000Z-fixture.dump.age";
  const place = async (name, days, text = "fixture") => {
    await mkdir(env.BACKUP_DIR, { recursive: true });
    const file = join(env.BACKUP_DIR, name);
    await writeFile(file, text);
    const when = new Date(Date.now() - days * DAY);
    await utimes(file, when, when);
  };
  const dumped = async () =>
    (await readFile(join(root, "calls"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((call) => call.name === "pg_dump")
      .at(-1).args;
  it("leaves the history rows out only while a full dump is under a week old", async () => {
    env.DATABASE_HISTORY = "weekly";
    // Nothing yet: full.
    const first = await runBackup(env);
    expect(first).toMatchObject({ daily: false });
    expect(first.filename).toMatch(/^hd-crm-\d{8}T/);
    expect(await dumped()).toEqual([
      "--format=custom",
      "--no-owner",
      "--no-acl",
    ]);
    // Then the daily one, recorded like any other backup.
    const second = await runBackup(env);
    expect(second).toMatchObject({ daily: true });
    // The name the ledger accepts (update 026).
    expect(second.filename).toMatch(/^hd-crm-daily-[A-Za-z0-9_-]+\.dump\.age$/);
    expect(await dumped()).toEqual(expect.arrayContaining(skipped));
    expect(await readFile(join(root, "ledger"), "utf8")).toContain(
      `'${second.filename}',true,`,
    );
    // A backup asked for by hand is always full.
    expect(await runBackup({ ...env, HD_CRM_BACKUP_FORCE: "1" })).toMatchObject(
      { daily: false },
    );
  }, 15000);
  it("takes a full dump again after a week, whatever else is in the folder", async () => {
    env.DATABASE_HISTORY = "weekly";
    await place(full, 6.6);
    await place("hd-crm-daily-20261207T000000000Z-fixture.dump.age", 0.5);
    await place("hd-crm-20261207T000000000Z-empty.dump.age", 0.5, "");
    await place("hd-crm-files-20261207T000000000Z-fixture.tar.age", 0.5);
    expect(await runBackup(env)).toMatchObject({ daily: false });
  }, 15000);
  it("never removes the newest full dump, and still removes older ones", async () => {
    env.DATABASE_HISTORY = "weekly";
    await place("hd-crm-20261020T000000000Z-older.dump.age", 45);
    await place(full, 6);
    await place("hd-crm-daily-20261020T000000000Z-old.dump.age", 40);
    const result = await runBackup(env);
    expect((await readdir(env.BACKUP_DIR)).sort()).toEqual(
      [full, result.filename].sort(),
    );
  }, 15000);
  it("stays full every day unless switched on, and refuses a mistyped setting", async () => {
    await place(full, 1);
    for (const value of [undefined, "", "daily"])
      expect(
        await runBackup({ ...env, DATABASE_HISTORY: value }),
      ).toMatchObject({ daily: false });
    await expect(
      runBackup({ ...env, DATABASE_HISTORY: "never" }),
    ).rejects.toThrow("DATABASE_HISTORY must be daily or weekly");
  }, 15000);
});
