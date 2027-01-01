import {
  mkdtemp,
  mkdir,
  writeFile,
  readdir,
  readFile,
  rm,
  utimes,
  unlink,
  truncate,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runFileBackup, restoreSnapshot } from "../../deploy/backup-files.mjs";
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

let root, env, store, downloads, hooks;
const md5 = (s) => createHash("md5").update(s).digest("hex");
const put = (bucket, path, data, updated = "2026-12-01T00:00:00Z") =>
  ((store[bucket] ||= {})[path] = { data: Buffer.from(data), updated });
// Storage REST stand-in with real-looking metadata (ETag = MD5).
const storage = {
  listBuckets: async () => Object.keys(store),
  list: async (bucket, prefix, offset) => {
    if (offset) return [];
    const names = new Map();
    for (const [path, o] of Object.entries(store[bucket] || {})) {
      if (prefix && !path.startsWith(prefix + "/")) continue;
      const [first, ...more] = (
        prefix ? path.slice(prefix.length + 1) : path
      ).split("/");
      names.set(
        first,
        more.length
          ? { name: first, id: null }
          : {
              name: first,
              id: "id-" + path,
              updated_at: o.updated,
              metadata: { eTag: `"${md5(o.data)}"`, size: o.data.length },
            },
      );
    }
    return [...names.values()];
  },
  download: async (bucket, path) => {
    downloads.push(bucket + "/" + path);
    const hook = hooks[bucket + "/" + path];
    if (hook) return hook();
    const o = store[bucket]?.[path];
    if (!o)
      throw Object.assign(new Error("Storage request failed."), {
        status: 400,
      });
    return Buffer.from(o.data);
  },
};
const sdir = () => join(env.BACKUP_DIR, "storage");
const indexes = async () =>
  (await readdir(join(sdir(), "runs")))
    .filter((f) => f.endsWith(".json.age") && !f.includes("-test."))
    .sort();
// Test set-up only: stands in for a completed --verify-baseline.
async function markVerified() {
  await mkdir(join(sdir(), "runs"), { recursive: true });
  await writeFile(
    join(sdir(), "runs", "hd-crm-files-index-test.json.age"),
    "AGE:{}",
  );
  await writeFile(
    join(sdir(), "verified.json"),
    JSON.stringify({ index: "hd-crm-files-index-test.json.age" }),
  );
}
const blobs = async () => readdir(join(sdir(), "blobs"));
const inc = async () => (
  existsSync(join(sdir(), "verified.json")) || (await markVerified()),
  runFileBackup({ ...env, STORAGE_MODE: "incremental" }, storage).then(
    (r) => r.snapshot,
  )
);
async function restore(index, extra = {}) {
  const target = join(root, "restore-" + Math.random().toString(36).slice(2));
  await restoreSnapshot(
    { ...env, ...extra },
    { index, identity: join(root, "key"), target },
  );
  const out = {};
  const walk = async (d, rel) => {
    for (const e of await readdir(d, { withFileTypes: true }))
      e.isDirectory()
        ? await walk(join(d, e.name), rel + e.name + "/")
        : (out[rel + e.name] = await readFile(join(d, e.name), "utf8"));
  };
  await walk(target, "");
  return out;
}
beforeEach(async () => {
  // The script re-checks every file on the 1st of a month (the monthly full
  // check), so on the 1st these tests failed. They run as if on the 2nd then,
  // at the real time of day; only Date is faked and the clock keeps moving.
  const now = new Date();
  if (now.getDate() === 1) {
    now.setDate(2);
    vi.useFakeTimers({ toFake: ["Date"], now, shouldAdvanceTime: true });
  }
  root = await mkdtemp(join(tmpdir(), "hd-inc-"));
  await mkdir(join(root, "bin"));
  // age stand-in: encrypt adds a marker; decrypt requires and removes it.
  await writeFile(
    join(root, "bin", "age"),
    "#!" +
      process.execPath +
      `
const dec=process.argv.includes('--decrypt');const d=[];process.stdin.on('data',c=>d.push(c));
process.stdin.on('end',()=>{const b=Buffer.concat(d),m=Buffer.from('AGE:');
if(!dec)return process.stdout.write(Buffer.concat([m,b]));
if(!b.subarray(0,4).equals(m))process.exit(1);process.stdout.write(b.subarray(4));});`,
    { mode: 0o700 },
  );
  env = {
    PATH: join(root, "bin") + ":/usr/bin:/bin",
    BACKUP_AGE_RECIPIENT: "age1fixture",
    BACKUP_DIR: join(root, "backups"),
  };
  store = {};
  downloads = [];
  hooks = {};
  put("property-photos", "p1/front.jpg", "front-photo");
  put("property-photos", "p1/gallery/back.jpg", "back-photo");
  put("knowledge-files", "kyc/lead-7/cnic.pdf", "private-kyc");
  put("recordings", "same.mp3", "front-photo"); // same content: stored once
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});
const tree = () =>
  Object.fromEntries(
    Object.entries(store).flatMap(([b, f]) =>
      Object.entries(f).map(([p, o]) => [b + "/" + p, o.data.toString()]),
    ),
  );

it("builds a complete encrypted baseline, stores identical content once, keeps no plain copies", async () => {
  const snap = await inc();
  expect(snap).toMatchObject({
    files: 4,
    downloaded: 4,
    reused: 0,
    skipped: 0,
  });
  expect(await blobs()).toHaveLength(3);
  expect(await indexes()).toEqual([snap.index]);
  // Everything except the name-free state went through age.
  for (const dir of ["blobs", "runs"])
    for (const f of await readdir(join(sdir(), dir)))
      expect(
        (await readFile(join(sdir(), dir, f), "utf8")).startsWith("AGE:"),
      ).toBe(true);
  const state = await readFile(join(sdir(), "state.json"), "utf8");
  expect(state).not.toContain("cnic"); // the state has no file names
  expect(await restore(snap.index)).toEqual(tree());
});

it("skips unchanged files, downloads only new and modified ones, drops deleted ones", async () => {
  const first = await inc();
  downloads = [];
  const same = await inc();
  expect(same).toMatchObject({ files: 4, downloaded: 0, reused: 4 });
  expect(downloads).toEqual([]);
  put("property-photos", "p2/new.jpg", "new-photo");
  put(
    "property-photos",
    "p1/front.jpg",
    "front-photo-v2",
    "2026-12-02T00:00:00Z",
  );
  delete store["knowledge-files"]["kyc/lead-7/cnic.pdf"];
  const later = await inc();
  expect(later).toMatchObject({ files: 4, downloaded: 2, reused: 2 });
  expect(downloads.sort()).toEqual([
    "property-photos/p1/front.jpg",
    "property-photos/p2/new.jpg",
  ]);
  expect(await restore(later.index)).toEqual(tree());
  // The first snapshot still restores, with the deleted and the old file.
  const old = await restore(first.index);
  expect(old["knowledge-files/kyc/lead-7/cnic.pdf"]).toBe("private-kyc");
  expect(old["property-photos/p1/front.jpg"]).toBe("front-photo");
});

it("handles a file replaced and a file deleted while the run reads them", async () => {
  hooks["property-photos/p1/front.jpg"] = () => {
    delete hooks["property-photos/p1/front.jpg"];
    put("property-photos", "p1/front.jpg", "replaced", "2026-12-03T00:00:00Z");
    return Buffer.from("front-photo-but-truncated"); // does not match the listing
  };
  hooks["property-photos/p1/gallery/back.jpg"] = () => {
    delete store["property-photos"]["p1/gallery/back.jpg"];
    throw Object.assign(new Error("Storage request failed."), { status: 400 });
  };
  const snap = await inc();
  expect(snap).toMatchObject({ files: 3, skipped: 1 });
  expect((await restore(snap.index))["property-photos/p1/front.jpg"]).toBe(
    "replaced",
  );
});

it("detects corrupted or missing stored files: repairs them on backup, refuses them on restore", async () => {
  const first = await inc();
  const [one] = await blobs();
  await truncate(join(sdir(), "blobs", one), 2);
  await expect(restore(first.index)).rejects.toThrow(
    /missing|damaged|age failed/,
  );
  downloads = [];
  const second = await inc(); // wrong size: downloaded and stored again
  expect(second.downloaded).toBeGreaterThan(0);
  expect(await restore(second.index)).toEqual(tree());
  await unlink(join(sdir(), "blobs", (await blobs())[0]));
  await expect(restore(second.index)).rejects.toThrow(/missing/);
});

it("a failed run publishes no index and leaves the state; leftovers are cleared next run", async () => {
  const first = await inc();
  const state = await readFile(join(sdir(), "state.json"), "utf8");
  put("property-photos", "p3/x.jpg", "x");
  hooks["property-photos/p3/x.jpg"] = () => {
    throw new Error("network down");
  };
  await expect(
    runFileBackup({ ...env, STORAGE_MODE: "incremental" }, storage),
  ).rejects.toThrow(/No new restore point/);
  expect(await indexes()).toEqual([first.index]);
  expect(await readFile(join(sdir(), "state.json"), "utf8")).toBe(state);
  const stale = join(sdir(), "runs", ".hd-crm-files-index-x.json.age.abc.tmp");
  await writeFile(stale, "half");
  const old = new Date(Date.now() - 2 * 3600000);
  await utimes(stale, old, old);
  delete hooks["property-photos/p3/x.jpg"];
  const next = await inc();
  expect(await indexes()).toEqual([first.index, next.index].sort());
  expect(existsSync(stale)).toBe(false);
  expect(next.downloaded).toBe(1);
});

it("never deletes stored files or earlier indexes", async () => {
  await inc();
  const before = await blobs();
  store = { "property-photos": {} };
  put("property-photos", "only.jpg", "only");
  await inc();
  await inc();
  const after = await blobs();
  for (const b of before) expect(after).toContain(b);
  expect(await indexes()).toHaveLength(3);
});

it("refuses incremental mode until a validation run is verified against its archive", async () => {
  await expect(
    runFileBackup({ ...env, STORAGE_MODE: "incremental" }, storage),
  ).rejects.toThrow(/verified baseline/);
  const a = await runFileBackup(
    { ...env, STORAGE_MODE: "archive+incremental" },
    storage,
  );
  expect(a.snapshot.files).toBe(4);
  await expect(
    runFileBackup({ ...env, STORAGE_MODE: "incremental" }, storage),
  ).rejects.toThrow(/verified baseline/);
  // A snapshot that differs from its archive is never marked verified.
  const blob = join(sdir(), "blobs", (await blobs())[0]);
  await writeFile(blob, "AGE:changed");
  const { verifyBaseline } = await import("../../deploy/backup-files.mjs");
  await expect(verifyBaseline(env, join(root, "key"))).rejects.toThrow();
  expect(existsSync(join(sdir(), "verified.json"))).toBe(false);
  const b = await runFileBackup(
    { ...env, STORAGE_MODE: "archive+incremental" },
    storage,
  );
  expect(await verifyBaseline(env, join(root, "key"))).toEqual({ files: 4 });
  expect(
    (await readdir(env.BACKUP_DIR)).filter((f) => f.startsWith(".verify-")),
  ).toEqual([]);
  const c = await runFileBackup(
    { ...env, STORAGE_MODE: "incremental" },
    storage,
  );
  expect(c.snapshot).toMatchObject({ files: 4, downloaded: 0, reused: 4 });
  expect(b.filename).toBeTruthy();
});

it("verifies with a tar that stops reading at the archive's end, like Linux's", async () => {
  const saved = await runFileBackup(
    { ...env, STORAGE_MODE: "archive+incremental" },
    storage,
  );
  const size =
    (await readFile(join(env.BACKUP_DIR, saved.filename))).length - 4;
  await writeFile(
    join(root, "bin", "tar"),
    `#!/bin/bash\nhead -c ${size} | /usr/bin/tar "$@"\n`,
    { mode: 0o700 },
  );
  // Padding still arrives after tar has finished.
  const age = join(root, "bin", "age");
  const plain = "process.stdout.write(b.subarray(4));";
  const script = await readFile(age, "utf8");
  expect(script).toContain(plain);
  await writeFile(
    age,
    script.replace(
      plain,
      plain +
        `if(b.length===${size + 4})setTimeout(()=>process.stdout.write(Buffer.alloc(300000)),400);`,
    ),
    { mode: 0o700 },
  );
  const { verifyBaseline } = await import("../../deploy/backup-files.mjs");
  expect(await verifyBaseline(env, join(root, "key"))).toEqual({ files: 4 });
  // An archive cut short is still refused.
  const file = join(env.BACKUP_DIR, saved.filename);
  await writeFile(file, (await readFile(file)).subarray(0, 700));
  await rm(join(sdir(), "verified.json"));
  await expect(verifyBaseline(env, join(root, "key"))).rejects.toThrow();
  expect(existsSync(join(sdir(), "verified.json"))).toBe(false);
});

it("checks free disk space first; a shortage fails only the snapshot, never the archive", async () => {
  const low = await runFileBackup(
    {
      ...env,
      STORAGE_MODE: "archive+incremental",
      STORAGE_FREE_MARGIN_MB: "1000000000",
    },
    storage,
  );
  expect(low.filename).toMatch(/\.tar\.age$/);
  expect(low.snapshot).toEqual({ failed: true });
  expect(await indexes()).toEqual([]);
  expect(existsSync(join(sdir(), "state.json"))).toBe(false);
});

it("keeps the full archive unchanged by default; validation mode reuses its downloads", async () => {
  const plain = await runFileBackup(env, storage);
  expect(plain.snapshot).toBeNull();
  expect(existsSync(sdir())).toBe(false);
  downloads = [];
  const both = await runFileBackup(
    { ...env, STORAGE_MODE: "archive+incremental" },
    storage,
  );
  expect(both.filename).toMatch(/^hd-crm-files-.*\.tar\.age$/);
  expect(both.snapshot).toMatchObject({ files: 4, downloaded: 4 });
  expect(downloads).toHaveLength(4); // Storage read once for both
  expect(await restore(both.snapshot.index)).toEqual(tree());
  // A snapshot failure never fails the full archive.
  put("property-photos", "p9/new.jpg", "new"); // must be read, so it is checked
  hooks["property-photos/p9/new.jpg"] = () => Buffer.from("tampered");
  const kept = await runFileBackup(
    { ...env, STORAGE_MODE: "archive+incremental" },
    storage,
  );
  expect(kept.filename).toMatch(/\.tar\.age$/);
  expect(kept.snapshot).toEqual({ failed: true });
  await expect(
    runFileBackup({ ...env, STORAGE_MODE: "bogus" }, storage),
  ).rejects.toThrow(/STORAGE_MODE/);
});

const realAge = join(homedir(), ".local", "bin", "age");
it.skipIf(!existsSync(realAge) || !existsSync(realAge + "-keygen"))(
  "round-trips with real age encryption",
  async () => {
    execFileSync(realAge + "-keygen", ["-o", join(root, "key")], {
      stdio: "ignore",
    });
    const recipient = execFileSync(
      realAge + "-keygen",
      ["-y", join(root, "key")],
      { encoding: "utf8" },
    ).trim();
    await markVerified();
    const real = {
      ...env,
      PATH: join(homedir(), ".local", "bin") + ":/usr/bin:/bin",
      BACKUP_AGE_RECIPIENT: recipient,
    };
    const snap = (
      await runFileBackup({ ...real, STORAGE_MODE: "incremental" }, storage)
    ).snapshot;
    for (const b of await blobs())
      expect(await readFile(join(sdir(), "blobs", b), "utf8")).toContain(
        "age-encryption.org",
      );
    for (const f of [
      ...(await blobs()).map((b) => join("blobs", b)),
      ...(await indexes()).map((i) => join("runs", i)),
    ])
      for (const plain of ["private-kyc", "cnic", "front-photo"])
        expect(await readFile(join(sdir(), f), "utf8")).not.toContain(plain);
    expect(await restore(snap.index, real)).toEqual(tree());
  },
);
