import { salesRpc } from "../routes/sales.routes.js";
// Update 101: Auto Shuffle Live. The database's own refusals (HS409: a run
// already undone, a lead already closed) keep their message; anything else
// as every sales call.
export const liveUpdate = "101 after 100";
export async function shuffleRpc(db, name, args) {
  const { data, error } = await db.rpc(name, args);
  if (!error) return data;
  const custom = /^HS(\d{3})$/.exec(error.code || "");
  if (custom)
    throw Object.assign(new Error(error.message), {
      status: Number(custom[1]),
    });
  return salesRpc({ rpc: async () => ({ error }) }, name, args, liveUpdate);
}

// One run: its parts (each at most 100 leads, one database call, every move
// under the assignment lock and decided again on the locked lead) while more
// is planned, at most `maxParts`. Any other status (off, not_due, missed,
// closed, done_today, failed...) ends it.
// actor: the administrator pressing Run now, or null for the scheduled run.
// now: the time a scheduled run decides with (tests only).
export async function runShuffle(
  db,
  actor,
  trigger,
  request,
  { maxParts = 10, now } = {},
) {
  const parts = [];
  let last;
  while (parts.length < maxParts) {
    last = await shuffleRpc(db, "shuffle_run", {
      p_actor: actor,
      p_trigger: trigger,
      p_request: request,
      ...(now && { p_now: now }),
    });
    if (!["moved", "skipped", "nothing"].includes(last?.status)) break;
    parts.push(last);
    if (!last.more) break;
  }
  const sum = (k) => parts.reduce((n, p) => n + (p[k] || 0), 0);
  return {
    status: parts.length
      ? sum("moved")
        ? "moved"
        : parts[parts.length - 1].status
      : last?.status,
    reason: last?.reason,
    planned: parts[0]?.planned ?? 0,
    moved: sum("moved"),
    skipped: sum("skipped"),
    runs: parts.map((p) => p.run_id),
  };
}
