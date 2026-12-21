import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, lstat, rename, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function databaseEnvironment(env) {
  let url;
  try {
    url = new URL(env.SUPABASE_DB_URL);
  } catch {
    throw new Error(
      "Configure SUPABASE_DB_URL in the private backup environment.",
    );
  }
  const ssl = url.searchParams.get("sslmode") || "verify-full";
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    !url.password ||
    !url.pathname.slice(1) ||
    url.port === "6543" ||
    !["require", "verify-full"].includes(ssl)
  )
    throw new Error(
      "Use a TLS direct/session database connection, not a transaction pooler.",
    );
  return {
    PATH: env.PATH,
    PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: ssl,
    PGCONNECT_TIMEOUT: "30",
    PGAPPNAME: "hd-crm-backup",
    ...(env.PGSSLROOTCERT ? { PGSSLROOTCERT: env.PGSSLROOTCERT } : {}),
  };
}
// Error output is kept (last 8 KB only) so a failure can say why. It is
// never printed raw: failureDetail() removes credentials and data first.
function command(name, args, env, input) {
  const process = spawn(name, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let errors = "";
  process.stderr.on("data", (chunk) => {
    errors = (errors + chunk).slice(-8192);
  });
  const done = new Promise((resolve, reject) => {
    process.once("error", () =>
      reject(
        Object.assign(new Error(name + " could not start."), { tool: name }),
      ),
    );
    process.once("close", (code, signal) =>
      code === 0
        ? resolve()
        : reject(
            Object.assign(new Error(name + " failed."), {
              tool: name,
              code,
              signal,
            }),
          ),
    );
  });
  done.catch(() => {});
  if (input !== undefined) {
    process.stdin.on("error", () => {});
    process.stdin.end(input);
    process.stdout.resume();
  }
  return { process, done, errors: () => errors };
}
const DETAIL_LINE =
  /^(?:[a-z_]+:\s*)?(detail|context|hint|query|statement|command was|line \d+)\b/i;
// One short, safe line about a failure: no passwords, keys, connection
// strings, host or user names, and no detail/query lines (they can quote data).
export function failureDetail(text, secrets = [], identifiers = []) {
  let out = String(text || "");
  for (const value of secrets.filter((v) => v && v.length >= 4))
    out = out.split(value).join("[redacted]");
  for (const value of identifiers.filter((v) => v && v.length >= 9))
    out = out.split(value).join("[redacted]");
  out = out
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]")
    .replace(
      /\b(password|passwd|pwd|token|apikey|key|secret)(\s*[=:]\s*)\S+/gi,
      "$1$2[redacted]",
    )
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[token]")
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, "[redacted]");
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !DETAIL_LINE.test(line))
    .slice(-3)
    .map((line) => line.slice(0, 240))
    .join(" | ");
}
async function ledger(env, filename, success, bytes = 0, sha = null) {
  // Filename/digest are generated internally; no URL, password or path enters SQL.
  const sql = `select public.record_backup('${filename}',${success},${bytes},${sha ? "'" + sha + "'" : "null"});\n`;
  await command("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1"], env, sql).done;
}
// Two history tables only ever grow: every lead shown in a list adds a row to
// both (who saw which number). They are most of a dump, and each dump sends
// all of them again. With DATABASE_HISTORY=weekly their rows are saved in one
// full dump a week; the dumps in between ("hd-crm-daily-...") hold everything
// else, and these two tables empty. HD_CRM_BACKUP_FORCE=1 is always full.
export const HISTORY = ["public.audit_log", "crm_private.phone_reveals"];
const FULL = /^hd-crm-\d{8}T[A-Za-z0-9_-]+\.dump\.age$/;
async function newestFull(dir) {
  let newest = null;
  for (const entry of await readdir(dir)) {
    if (!FULL.test(entry)) continue;
    const stat = await lstat(join(dir, entry));
    if (stat.isFile() && stat.size && !(newest?.time >= stat.mtimeMs))
      newest = { entry, time: stat.mtimeMs };
  }
  return newest;
}
async function skipsHistory(env, dir) {
  if (!["", "daily", "weekly"].includes(env.DATABASE_HISTORY || ""))
    throw new Error("DATABASE_HISTORY must be daily or weekly.");
  if (env.DATABASE_HISTORY !== "weekly" || env.HD_CRM_BACKUP_FORCE === "1")
    return false;
  // Half a day short of a week, so the weekly dump does not drift later.
  const age = Date.now() - ((await newestFull(dir))?.time ?? 0);
  return age >= 0 && age < 6.5 * 86400000;
}
export async function runBackup(env = process.env) {
  const pgEnv = databaseEnvironment(env);
  if (!/^age1[a-z0-9]+$/.test(env.BACKUP_AGE_RECIPIENT || ""))
    throw new Error(
      "Configure the public BACKUP_AGE_RECIPIENT; never put the decryption key on the VPS.",
    );
  const dir = resolve(env.BACKUP_DIR || "/var/backups/hd-crm");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const daily = await skipsHistory(env, dir);
  const filename =
    (daily ? "hd-crm-daily-" : "hd-crm-") +
    new Date().toISOString().replace(/[^0-9TZ]/g, "") +
    "-" +
    randomUUID() +
    ".dump.age";
  const file = join(dir, filename),
    partial = file + ".partial";
  let dump,
    encrypt,
    timer,
    timedOut = false;
  let received = 0;
  const started = Date.now();
  try {
    dump = command(
      "pg_dump",
      [
        "--format=custom",
        "--no-owner",
        "--no-acl",
        ...(daily
          ? HISTORY.map((table) => "--exclude-table-data=" + table)
          : []),
      ],
      pgEnv,
    );
    dump.process.stdin.end();
    encrypt = command(
      "age",
      ["--encrypt", "--recipient", env.BACKUP_AGE_RECIPIENT],
      { PATH: env.PATH },
    );
    timer = setTimeout(() => {
      timedOut = true;
      dump.process.kill("SIGKILL");
      encrypt.process.kill("SIGKILL");
    }, 2 * 3600000);
    // Counts the compressed dump bytes pg_dump produced (not network bytes).
    dump.process.stdout.on("data", (chunk) => (received += chunk.length));
    await Promise.all([
      pipeline(dump.process.stdout, encrypt.process.stdin),
      pipeline(
        encrypt.process.stdout,
        createWriteStream(partial, { flags: "wx", mode: 0o600 }),
      ),
      dump.done,
      encrypt.done,
    ]);
    const info = await lstat(partial);
    if (!info.size) throw new Error("Encrypted backup is empty.");
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(partial)) digest.update(chunk);
    await rename(partial, file);
    await ledger(pgEnv, filename, true, info.size, digest.digest("hex"));
    // Prune only our completed encrypted files after a successful ledger write,
    // and never the newest full dump: the daily ones need its history.
    const keep = (await newestFull(dir))?.entry;
    for (const entry of await readdir(dir)) {
      if (
        !/^hd-crm-[A-Za-z0-9_-]+\.dump\.age$/.test(entry) ||
        entry === filename ||
        entry === keep
      )
        continue;
      const path = join(dir, entry),
        stat = await lstat(path);
      if (
        stat.isFile() &&
        !stat.isSymbolicLink() &&
        stat.mtimeMs < Date.now() - 30 * 86400000
      )
        await unlink(path);
    }
    return { filename, bytes: info.size, daily };
  } catch (error) {
    const exit = await Promise.race([
      dump?.done.then(
        () => "pg_dump exit 0",
        (e) =>
          e.signal ? "pg_dump signal " + e.signal : "pg_dump exit " + e.code,
      ),
      new Promise((r) => setTimeout(() => r("pg_dump still running"), 200)),
    ]);
    const reason = failureDetail(
      dump?.errors() || encrypt?.errors() || error?.message,
      [
        pgEnv.PGPASSWORD,
        env.SUPABASE_DB_URL,
        env.SUPABASE_SERVICE_ROLE_KEY,
        env.BACKUP_AGE_RECIPIENT,
      ],
      [pgEnv.PGHOST, pgEnv.PGUSER],
    );
    const detail =
      `Backup failure detail (${new Date().toISOString()}, after ${Math.round((Date.now() - started) / 1000)} s, ` +
      `${(received / 1e6).toFixed(1)} MB compressed dump received, ${timedOut ? "stopped at the 2-hour limit" : exit || "pg_dump not started"}): ` +
      (reason || "no error output");
    dump?.process.kill("SIGKILL");
    encrypt?.process.kill("SIGKILL");
    await unlink(partial).catch(() => {});
    await ledger(pgEnv, filename, false).catch(() => {});
    throw Object.assign(
      new Error(
        "Backup failed. Check database connectivity, pg_dump/age availability and update 026. No success is recorded unless encryption and the ledger both complete.",
      ),
      { detail },
    );
  } finally {
    clearTimeout(timer);
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const result = await runBackup();
    console.log("Encrypted database backup recorded:", result.filename);
  } catch (error) {
    console.error(error.message);
    if (error.detail) console.error(error.detail);
    process.exitCode = 1;
  }
}
