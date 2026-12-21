// Encrypted copy of every uploaded file (property photos, documentation and
// KYC files, call recordings). Database dumps never include Storage objects.
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function exit(child, name) {
  return new Promise((resolve, reject) => {
    child.once("error", () => reject(new Error(name + " could not start.")));
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error(name + " failed.")),
    );
  });
}
// Dependency-free Storage REST client (Node's fetch), so the scheduled job
// can run from a private folder outside macOS-protected locations.
export function storageClient(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)
    throw new Error("Configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  const base = new URL("storage/v1/", env.SUPABASE_URL.replace(/\/?$/, "/"));
  const headers = {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
  };
  const call = async (path, options = {}) => {
    const response = await fetch(new URL(path, base), {
      ...options,
      headers: { ...headers, ...options.headers },
      signal: AbortSignal.timeout(120000),
    });
    if (!response.ok)
      throw Object.assign(new Error("Storage request failed."), {
        status: response.status,
      });
    return response;
  };
  const segments = (path) => path.split("/").map(encodeURIComponent).join("/");
  return {
    listBuckets: async () =>
      (await (await call("bucket")).json()).map((b) => b.name),
    list: async (bucket, prefix, offset) =>
      (
        await call("object/list/" + encodeURIComponent(bucket), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prefix,
            limit: 1000,
            offset,
            sortBy: { column: "name", order: "asc" },
          }),
        })
      ).json(),
    download: async (bucket, path) =>
      Buffer.from(
        await (
          await call(
            "object/" + encodeURIComponent(bucket) + "/" + segments(path),
          )
        ).arrayBuffer(),
      ),
  };
}
// Downloads one bucket into staging, following folders page by page.
async function copyBucket(storage, bucket, staging, objects = []) {
  let count = 0;
  const folders = [""];
  while (folders.length) {
    const prefix = folders.shift();
    for (let offset = 0; ; offset += 1000) {
      const listed = await storage.list(bucket, prefix, offset);
      if (!Array.isArray(listed)) throw new Error("Storage listing failed.");
      for (const item of listed) {
        const path = prefix ? prefix + "/" + item.name : item.name;
        // Storage reports folders without an object id.
        if (item.id == null) {
          folders.push(path);
          continue;
        }
        const target = resolve(staging, bucket, path);
        if (!target.startsWith(resolve(staging, bucket) + sep))
          throw new Error("Unsafe storage object path.");
        const data = await storage.download(bucket, path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, data, { mode: 0o600 });
        objects.push({ bucket, path, ...meta(item), staged: target });
        count++;
      }
      if (listed.length < 1000) break;
    }
  }
  return count;
}
export async function runFileBackup(env = process.env, client) {
  if (!/^age1[a-z0-9]+$/.test(env.BACKUP_AGE_RECIPIENT || ""))
    throw new Error(
      "Configure the public BACKUP_AGE_RECIPIENT; keep the private key elsewhere.",
    );
  const storage = client || storageClient(env);
  const mode = env.STORAGE_MODE || "archive";
  if (!["archive", "archive+incremental", "incremental"].includes(mode))
    throw new Error(
      "STORAGE_MODE must be archive, archive+incremental or incremental.",
    );
  if (mode === "incremental") {
    // Daily incremental runs only after a validation run was restored and
    // matched its full archive file by file (--verify-baseline).
    await requireVerifiedBaseline(env);
    // Monthly (the 1st) or STORAGE_FULL=1: download and check every file again.
    const full = env.STORAGE_FULL === "1" || new Date().getDate() === 1;
    try {
      return {
        snapshot: await saveSnapshot(
          env,
          await listAll(storage),
          (o) => storage.download(o.bucket, o.path),
          { full, storage },
        ),
      };
    } catch {
      throw new Error(
        "Incremental file backup failed. No new restore point was recorded; earlier ones were kept.",
      );
    }
  }
  const dir = resolve(env.BACKUP_DIR || "/var/backups/hd-crm");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const filename =
    "hd-crm-files-" +
    new Date().toISOString().replace(/[^0-9TZ]/g, "") +
    "-" +
    randomUUID() +
    ".tar.age";
  const file = join(dir, filename),
    partial = file + ".partial";
  // Plain copies exist only in this private folder and are always removed.
  const staging = await mkdtemp(join(dir, ".files-"));
  try {
    const buckets = await storage.listBuckets();
    if (!Array.isArray(buckets))
      throw new Error("Storage buckets could not be listed.");
    let files = 0;
    const objects = [];
    for (const bucket of buckets)
      files += await copyBucket(storage, bucket, staging, objects);
    const tar = spawn("tar", ["-C", staging, "-cf", "-", "."], {
      env: { PATH: env.PATH },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const age = spawn(
      "age",
      ["--encrypt", "--recipient", env.BACKUP_AGE_RECIPIENT],
      { env: { PATH: env.PATH }, stdio: ["pipe", "pipe", "ignore"] },
    );
    age.stdin.on("error", () => {});
    await Promise.all([
      pipeline(tar.stdout, age.stdin),
      pipeline(
        age.stdout,
        createWriteStream(partial, { flags: "wx", mode: 0o600 }),
      ),
      exit(tar, "tar"),
      exit(age, "age"),
    ]);
    const info = await lstat(partial);
    if (!info.size) throw new Error("Encrypted file backup is empty.");
    await rename(partial, file);
    for (const entry of await readdir(dir)) {
      if (
        !/^hd-crm-files-[A-Za-z0-9_-]+\.tar\.age$/.test(entry) ||
        entry === filename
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
    // Validation (archive+incremental): the snapshot is built from the files
    // just downloaded, so Storage is read once. Its failure never fails the
    // full archive above.
    let snapshot = null;
    if (mode === "archive+incremental")
      snapshot = await saveSnapshot(env, objects, (o) => readFile(o.staged), {
        archive: filename,
      }).catch(() => ({ failed: true }));
    return { filename, files, bytes: info.size, snapshot };
  } catch {
    await unlink(partial).catch(() => {});
    throw new Error(
      "File backup failed. Check the Supabase connection, tar/age availability and free disk space. Earlier backups were kept.",
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
// ---- Incremental snapshots (design from the hd-crm-backups project, kept on
// this Mac instead of B2). BACKUP_DIR/storage/ holds:
// - blobs/<SHA-256 of content>.age: each file version once, encrypted;
// - runs/hd-crm-files-index-*.json.age: one encrypted index per complete
//   run, naming every file (bucket, path, size, ETag, SHA-256). An index plus
//   the blobs it names restores that whole run; no other run is needed;
// - state.json: no names, only path digests, ETags, sizes and checksums.
// Nothing here is ever deleted yet (no clean-up of unused blobs).
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const pathKey = (bucket, path) => sha256(bucket + "\0" + path);
const plainMd5 = (etag) =>
  /^"?([0-9a-f]{32})"?$/i.exec(etag || "")?.[1]?.toLowerCase();
export const meta = (item) => ({
  size: Number(item.metadata?.size ?? item.metadata?.contentLength ?? -1),
  etag: String(item.metadata?.eTag ?? ""),
  updated: String(item.updated_at ?? item.metadata?.lastModified ?? ""),
});
// Size always; MD5 too when the ETag is a plain MD5 (single-part uploads).
const matches = (object, data) =>
  data.length === object.size &&
  (!plainMd5(object.etag) ||
    createHash("md5").update(data).digest("hex") === plainMd5(object.etag));
function age(env, args, input) {
  return new Promise((ok, fail) => {
    const child = spawn("age", args, {
      env: { PATH: env.PATH },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const out = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.once("error", () => fail(new Error("age could not start.")));
    child.once("close", (code) =>
      code === 0 ? ok(Buffer.concat(out)) : fail(new Error("age failed.")),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
const encrypt = (env, data) =>
  age(env, ["--encrypt", "--recipient", env.BACKUP_AGE_RECIPIENT], data);
// Writes privately under a temporary name, then renames: readers never see
// a half-written file.
async function publish(path, data) {
  const temp = join(
    dirname(path),
    "." + basename(path) + "." + randomUUID() + ".tmp",
  );
  try {
    await writeFile(temp, data, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {}); // e.g. a full disk: no half file stays
    throw error;
  }
}
// Temporary files left by an interrupted run (over an hour old) are removed.
async function clearInterrupted(dir) {
  for (const entry of await readdir(dir)) {
    if (!/^\..*\.tmp$/.test(entry)) continue;
    const info = await lstat(join(dir, entry));
    if (info.isFile() && info.mtimeMs < Date.now() - 3600000)
      await unlink(join(dir, entry));
  }
}
export async function listAll(storage) {
  const buckets = await storage.listBuckets();
  if (!Array.isArray(buckets))
    throw new Error("Storage buckets could not be listed.");
  const objects = [];
  for (const bucket of buckets) {
    const folders = [""];
    while (folders.length) {
      const prefix = folders.shift();
      for (let offset = 0; ; offset += 1000) {
        const listed = await storage.list(bucket, prefix, offset);
        if (!Array.isArray(listed)) throw new Error("Storage listing failed.");
        for (const item of listed) {
          const path = prefix ? prefix + "/" + item.name : item.name;
          if (item.id == null) folders.push(path);
          else objects.push({ bucket, path, ...meta(item) });
        }
        if (listed.length < 1000) break;
      }
    }
  }
  return objects;
}
// The object's current metadata, or null once it no longer exists.
async function current(storage, object) {
  const cut = object.path.lastIndexOf("/");
  const prefix = cut < 0 ? "" : object.path.slice(0, cut);
  for (let offset = 0; ; offset += 1000) {
    const listed = await storage.list(object.bucket, prefix, offset);
    const hit = listed.find(
      (i) => i.id != null && i.name === object.path.slice(cut + 1),
    );
    if (hit) return { ...object, ...meta(hit) };
    if (listed.length < 1000) return null;
  }
}
export async function saveSnapshot(
  env,
  objects,
  read,
  { full = false, storage, archive = null } = {},
) {
  const root = resolve(env.BACKUP_DIR || "/var/backups/hd-crm", "storage");
  const blobs = join(root, "blobs"),
    runs = join(root, "runs");
  for (const dir of [root, blobs, runs])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  await clearInterrupted(blobs);
  await clearInterrupted(runs);
  await clearInterrupted(root);
  let previous = {};
  try {
    previous =
      JSON.parse(await readFile(join(root, "state.json"), "utf8")).files || {};
  } catch {} // no or damaged state: every file is downloaded again
  // Free space first: everything to be stored plus a margin (default 256 MB),
  // so a full disk never interrupts the run or touches earlier backups.
  const needed = objects
    .filter((o) => {
      const r = previous[pathKey(o.bucket, o.path)];
      return (
        full ||
        !r ||
        r.etag !== o.etag ||
        r.size !== o.size ||
        r.updated !== o.updated
      );
    })
    .reduce((sum, o) => sum + Math.max(0, o.size) * 1.05, 0);
  const disk = await statfs(root);
  if (
    disk.bavail * disk.bsize <
    needed + Number(env.STORAGE_FREE_MARGIN_MB || 256) * 1e6
  )
    throw new Error("Not enough free disk space for the incremental snapshot.");
  const stored = async (record) =>
    (await lstat(join(blobs, record.sha256 + ".age")).catch(() => null))
      ?.size === record.blobSize;
  const next = {},
    files = [];
  let downloaded = 0,
    reused = 0,
    skipped = 0;
  for (let object of objects) {
    const key = pathKey(object.bucket, object.path);
    let record = previous[key];
    if (
      !full &&
      record &&
      record.etag === object.etag &&
      record.size === object.size &&
      record.updated === object.updated &&
      (await stored(record))
    )
      reused++;
    else {
      // Read; if it does not match its listing, it was replaced or deleted
      // meanwhile: list it again and read once more, or skip it if gone.
      let data = null;
      for (let attempt = 0; attempt < 2 && object; attempt++) {
        data = await read(object).catch((error) => {
          if (storage && [400, 404].includes(error.status)) return null;
          throw error;
        });
        if (data && matches(object, data)) break;
        data = null;
        object = storage ? await current(storage, object) : object;
        if (!storage) break;
      }
      if (!object) {
        skipped++;
        continue;
      }
      if (!data) throw new Error("A file did not match its Storage checksum.");
      const digest = sha256(data);
      const blob = join(blobs, digest + ".age");
      const same = Object.values(next)
        .concat(Object.values(previous))
        .find((r) => r.sha256 === digest);
      let blobSize = same && (await stored(same)) ? same.blobSize : 0;
      if (!blobSize) {
        const sealed = await encrypt(env, data);
        await publish(blob, sealed);
        blobSize = sealed.length;
      }
      record = {
        etag: object.etag,
        size: object.size,
        updated: object.updated,
        sha256: digest,
        blobSize,
      };
      downloaded++;
    }
    next[key] = record;
    files.push({
      bucket: object.bucket,
      path: object.path,
      size: object.size,
      etag: object.etag,
      sha256: record.sha256,
    });
  }
  // The index is published only after every blob it names is in place, and
  // the state only after the index: a failed run leaves no restore point.
  const index =
    "hd-crm-files-index-" +
    new Date().toISOString().replace(/[^0-9TZ]/g, "") +
    "-" +
    randomUUID() +
    ".json.age";
  await publish(
    join(runs, index),
    await encrypt(
      env,
      Buffer.from(
        JSON.stringify({
          version: 1,
          created_at: new Date().toISOString(),
          files,
        }),
      ),
    ),
  );
  await publish(
    join(root, "state.json"),
    JSON.stringify({ version: 1, index, archive, files: next }),
  );
  return { index, files: files.length, downloaded, reused, skipped };
}
async function requireVerifiedBaseline(env) {
  const root = resolve(env.BACKUP_DIR || "/var/backups/hd-crm", "storage");
  const mark = await readFile(join(root, "verified.json"), "utf8").then(
    JSON.parse,
    () => null,
  );
  if (
    !mark?.index ||
    !(await lstat(join(root, "runs", basename(mark.index))).catch(() => null))
  )
    throw new Error(
      "Incremental mode needs a verified baseline: run with STORAGE_MODE=archive+incremental, then --verify-baseline.",
    );
}
// Phase A check: restores the latest validation snapshot and unpacks the full
// archive from the same run, both into a private temporary folder, and
// compares every file (path and SHA-256). Only an exact match marks the
// baseline verified. Plain copies are always removed.
export async function verifyBaseline(env, identity) {
  const dir = resolve(env.BACKUP_DIR || "/var/backups/hd-crm");
  const root = join(dir, "storage");
  const state = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  if (!state.index || !state.archive)
    throw new Error("No validation snapshot with a matching full archive yet.");
  const temp = await mkdtemp(join(dir, ".verify-"));
  try {
    await restoreSnapshot(env, {
      index: state.index,
      identity,
      target: join(temp, "snapshot"),
    });
    await mkdir(join(temp, "archive"), { mode: 0o700 });
    const tar = spawn("tar", ["-x", "-C", join(temp, "archive"), "-f", "-"], {
      env: { PATH: env.PATH },
      stdio: ["pipe", "ignore", "ignore"],
    });
    const opened = spawn("age", ["--decrypt", "--identity", identity], {
      env: { PATH: env.PATH },
      stdio: ["pipe", "pipe", "ignore"],
    });
    tar.stdin.on("error", () => {});
    opened.stdin.on("error", () => {});
    // Linux's tar stops reading at the archive's end mark, before the padding
    // after it. Read the rest so age can finish; a cut or damaged archive
    // still fails tar, age or the comparison below.
    opened.stdout.pipe(tar.stdin);
    tar.stdin.once("close", () => opened.stdout.resume());
    await Promise.all([
      pipeline(
        createReadStream(join(dir, basename(state.archive))),
        opened.stdin,
      ),
      exit(opened, "age"),
      exit(tar, "tar"),
    ]);
    const sums = async (base) => {
      const out = {};
      const walk = async (d, rel) => {
        for (const e of await readdir(d, { withFileTypes: true }))
          if (e.isDirectory()) await walk(join(d, e.name), rel + e.name + "/");
          else out[rel + e.name] = sha256(await readFile(join(d, e.name)));
      };
      await walk(base, "");
      return out;
    };
    const [a, b] = [
      await sums(join(temp, "snapshot")),
      await sums(join(temp, "archive")),
    ];
    const keys = Object.keys(a).sort();
    if (
      keys.join("\n") !== Object.keys(b).sort().join("\n") ||
      keys.some((k) => a[k] !== b[k])
    )
      throw new Error("The snapshot does not match its full archive.");
    await publish(
      join(root, "verified.json"),
      JSON.stringify({
        version: 1,
        index: state.index,
        archive: state.archive,
        files: keys.length,
        verified_at: new Date().toISOString(),
      }),
    );
    return { files: keys.length };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
// Restores one run into an empty folder with the private key (never kept
// with the backups): every file is checked against its size and SHA-256.
export async function restoreSnapshot(env, { index, identity, target }) {
  const root = resolve(env.BACKUP_DIR || "/var/backups/hd-crm", "storage");
  const open = (data) => age(env, ["--decrypt", "--identity", identity], data);
  const list = JSON.parse(
    (
      await open(await readFile(join(root, "runs", basename(index))))
    ).toString(),
  );
  const base = resolve(target);
  await mkdir(base, { recursive: true, mode: 0o700 });
  for (const file of list.files) {
    const out = resolve(base, file.bucket, file.path);
    if (!out.startsWith(base + sep))
      throw new Error("Unsafe path in the index.");
    const sealed = await readFile(
      join(root, "blobs", file.sha256 + ".age"),
    ).catch(() => {
      throw new Error("A stored file is missing: " + file.sha256);
    });
    const data = await open(sealed);
    if (data.length !== file.size || sha256(data) !== file.sha256)
      throw new Error("A stored file is damaged: " + file.sha256);
    await mkdir(dirname(out), { recursive: true, mode: 0o700 });
    await writeFile(out, data, { mode: 0o600, flag: "wx" });
  }
  return { files: list.files.length };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const at = process.argv.indexOf("--restore");
    const check = process.argv.indexOf("--verify-baseline");
    if (check > 0) {
      const result = await verifyBaseline(process.env, process.argv[check + 1]);
      console.log(
        `Baseline verified: ${result.files} files match the full archive.`,
      );
    } else if (at > 0) {
      const [index, identity, target] = process.argv.slice(at + 1);
      const result = await restoreSnapshot(process.env, {
        index,
        identity,
        target,
      });
      console.log(`Restored ${result.files} files to ${target}`);
    } else {
      const result = await runFileBackup();
      if (result.filename)
        console.log(
          `Encrypted file backup saved: ${result.filename} (${result.files} files)`,
        );
      const snap = result.snapshot;
      if (snap?.failed)
        console.error(
          "Incremental snapshot failed; the full backup above is unaffected.",
        );
      else if (snap)
        console.log(
          `Incremental file snapshot saved: ${snap.index} (${snap.files} files, ${snap.downloaded} new or changed, ${snap.reused} unchanged, ${snap.skipped} deleted during the run)`,
        );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
