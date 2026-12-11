import { runShuffle, shuffleRpc } from "../services/autoShuffle.js";
// Update 101: Auto Shuffle Live. Runs only when JOBS_ENABLED names
// autoShuffleLeads. Every tick asks the database, which decides: nothing
// unless the mode is Live, it is one of the run days (update 103: chosen on
// the Auto Shuffle page, the CRM's days off included), the run's window is
// open (from the run time for two hours, before the first-call cutoff) and
// today's run is not done. Then it moves what the dry run plans, as the
// administrator who saved the settings. A run that stops with an error is
// recorded for administrators (shuffle_run_failed) and tried again on the
// next tick, three times a day at most; the error still fails this tick.
export async function autoShuffleLeads(db, { now } = {}) {
  let result;
  try {
    result = await runShuffle(db, null, "schedule", "job:auto-shuffle", {
      now,
    });
  } catch (error) {
    await shuffleRpc(db, "shuffle_run_failed", {
      p_message: String(error?.message || "unknown error").slice(0, 200),
      p_request: "job:auto-shuffle",
      ...(now && { p_now: now }),
    }).catch(() => {});
    throw error;
  }
  if (result.status === "failed") throw new Error("Auto Shuffle run failed");
  return result;
}
