import { Router } from "express";
import { z } from "zod";
import { adminOnly } from "../middleware/role.js";
import { reportLimit, sensitiveLimit } from "../middleware/rateLimit.js";
import { salesRpc } from "./sales.routes.js";
import { safeguardRpc } from "./protection.routes.js";
import { uuid } from "../utils/validators.js";
import { runShuffle, shuffleRpc } from "../services/autoShuffle.js";

// Update 096: Smart Auto Shuffle settings and its Shadow Mode preview, for
// administrators. Nothing here moves a lead: the preview only reports which
// leads would move, to whom and why. There is no live mode. Update 097:
// contact gap, most agents per customer, receiving capacity and the review list.
// Update 099: no receiving percentages (one sent is refused with a clear
// message) and the protected pipeline's working days.
// Update 101: Live mode (typing LIVE), its run time, Run now, the runs with
// their moves and Undo, and administrators' decisions on the review list.
const days = z.number().int().min(1).max(30);
export const shuffleSettings = z
  .object({
    mode: z.enum(["off", "shadow", "live"]),
    confirm: z.literal("LIVE"),
    run_at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:00)?$/),
    never_worked_days: days,
    interested_days: days,
    missed_followup_days: days,
    low_priority_days: days,
    low_priority_outcomes: z
      .array(z.enum(["Busy", "Number off", "No answer"]))
      .max(3)
      .refine((v) => new Set(v).size === v.length),
    allow_previous_agents: z.boolean(),
    daily_cap: z.number().int().min(1).max(500),
    agent_daily_shuffle_cap: z.number().int().min(1).max(500),
    total_daily_shuffle_cap: z.number().int().min(1).max(5000),
    protected_inactive_days: z.number().int().min(15).max(60),
    receivers: z.array(z.object({ agent_id: uuid }).strict()).max(200),
    // Update 102: agents Auto Shuffle leaves alone.
    excluded_agents: z.array(z.object({ agent_id: uuid }).strict()).max(200),
    // Update 103: the days Auto Shuffle runs (ISO: 1 Monday … 7 Sunday).
    run_days: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine((v) => new Set(v).size === v.length),
  })
  .partial()
  .strict();
// Update 107: limits that held leads back, off for good (the migration sets
// them so they never apply). A page opened before the update still sends
// them: they are ignored, not refused, so its save still works.
export const retiredLimits = [
  "max_rotations",
  "cooldown_hours",
  "contact_gap_hours",
  "max_agents_contacted",
  "workload_cap",
  "uncalled_cap",
];
const withoutRetired = (body) =>
  body && typeof body === "object" && !Array.isArray(body)
    ? Object.fromEntries(Object.entries(body).filter(([k]) => !retiredLimits.includes(k)))
    : body;
const noPercent =
  "Choose receiving agents only: Auto Shuffle no longer uses percentages (it follows each agent's workload).";
const update = "096 after 095";
const rules = "099 after 098";
const page = z.coerce.number().int().min(1).max(100000).default(1);
const previewQuery = z
  .object({
    move_page: page,
    excluded_page: page,
    review_page: page,
    protected_page: page,
    page_size: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
const runsQuery = z
  .object({ page, page_size: z.coerce.number().int().min(1).max(50).default(20) })
  .strict();
// The leads chosen, and the agent the administrator saw with each: a lead
// whose agent changed since is not done (update 101).
const chosen = {
  lead_ids: z.array(uuid).min(1).max(200),
  expected: z.record(uuid, uuid.nullable()),
};
const reviewBody = z
  .discriminatedUnion("action", [
    z
      .object({
        action: z.literal("close_lost"),
        ...chosen,
        lost_reason: z.enum([
          "not_interested",
          "wrong_number",
          "no_response",
          "bought_elsewhere",
          "price",
          "location",
          "budget",
          "other",
        ]),
        note: z.string().trim().max(500).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("keep"),
        ...chosen,
        days: z.number().int().min(1).max(30),
        reason: z.string().trim().min(5).max(300),
      })
      .strict(),
    z
      .object({
        action: z.literal("move"),
        ...chosen,
        agent_id: uuid,
        reason: z.string().trim().min(5).max(300),
      })
      .strict(),
  ])
  .refine((b) => b.lead_ids.every((id) => Object.hasOwn(b.expected, id)), {
    message: "Reload the review list and choose the leads again.",
  });
const custodyBody = z
  .object({
    from_agent: uuid,
    to_agent: uuid,
    reason: z.string().trim().min(10).max(500),
    confirm: z.literal("TRANSFER"),
  })
  .strict();
// Excluded agents who are no longer active agents (disabled, deleted or
// re-roled after being excluded) are not in the settings' agent list, so the
// page could neither show nor untick them, and every save was refused. Name
// them, with why, so an administrator removes them on purpose.
export async function withInactiveExcluded(db, data) {
  const active = new Set((data?.agents ?? []).map((a) => a.id));
  const ids = [
    ...new Set(
      (Array.isArray(data?.excluded_agents) ? data.excluded_agents : [])
        .map((r) => r?.agent_id)
        .filter((id) => typeof id === "string" && !active.has(id)),
    ),
  ];
  if (!ids.length) return { ...data, excluded_inactive: [] };
  const { data: rows, error } = await db
    .from("profiles")
    .select("id,name,role,active,deleted_at")
    .in("id", ids);
  if (error) throw error;
  const found = new Map((rows ?? []).map((p) => [p.id, p]));
  return {
    ...data,
    excluded_inactive: ids.map((id) => {
      const p = found.get(id);
      return {
        agent_id: id,
        name: p?.name ?? null,
        reason: !p || p.deleted_at
          ? "Account deleted"
          : p.role !== "agent"
            ? "No longer an agent"
            : "Account disabled",
      };
    }),
  };
}
export function shuffleRouter(db) {
  const router = Router();
  router.get("/auto-shuffle/settings", adminOnly, async (req, res) =>
    res.json(
      await withInactiveExcluded(
        db,
        await salesRpc(db, "shuffle_settings_get", { p_actor: req.user.id }, rules),
      ),
    ),
  );
  router.put("/auto-shuffle/settings", adminOnly, sensitiveLimit, async (req, res) => {
    const sent = req.body?.receivers;
    if (Array.isArray(sent) && sent.some((r) => r && typeof r === "object" && "percent" in r))
      throw Object.assign(new Error(noPercent), { status: 400 });
    const settings = shuffleSettings.parse(withoutRetired(req.body));
    res.json(
      await withInactiveExcluded(
        db,
        await salesRpc(
          db,
          "shuffle_settings_save",
          { p_actor: req.user.id, p_settings: settings, p_request: req.id },
          rules,
        ),
      ),
    );
  });
  router.get("/auto-shuffle/preview", adminOnly, reportLimit, async (req, res) => {
    const q = previewQuery.parse(req.query);
    res.json(
      await salesRpc(
        db,
        "shuffle_preview",
        {
          p_actor: req.user.id,
          p_move_page: q.move_page,
          p_excluded_page: q.excluded_page,
          p_page_size: q.page_size,
          p_review_page: q.review_page,
          p_protected_page: q.protected_page,
        },
        rules,
      ),
    );
  });
  // Update 101: Run now (Live only): the moves the dry run plans now.
  router.post("/auto-shuffle/run", adminOnly, sensitiveLimit, async (req, res) =>
    res.json(await runShuffle(db, req.user.id, "manual", req.id)),
  );
  router.get("/auto-shuffle/runs", adminOnly, async (req, res) => {
    const q = runsQuery.parse(req.query);
    res.json(
      await shuffleRpc(db, "shuffle_runs_list", {
        p_actor: req.user.id,
        p_page: q.page,
        p_page_size: q.page_size,
      }),
    );
  });
  router.get("/auto-shuffle/runs/:id", adminOnly, async (req, res) =>
    res.json(
      await shuffleRpc(db, "shuffle_run_moves", {
        p_actor: req.user.id,
        p_run: uuid.parse(req.params.id),
      }),
    ),
  );
  router.post("/auto-shuffle/runs/:id/undo", adminOnly, sensitiveLimit, async (req, res) =>
    res.json(
      await shuffleRpc(db, "shuffle_run_undo", {
        p_actor: req.user.id,
        p_run: uuid.parse(req.params.id),
        p_request: req.id,
      }),
    ),
  );
  // Review list decisions: Close as Lost, Keep with the agent, Move.
  router.post("/auto-shuffle/review", adminOnly, sensitiveLimit, async (req, res) => {
    const b = reviewBody.parse(req.body);
    res.json(
      await shuffleRpc(db, "shuffle_review_action", {
        p_actor: req.user.id,
        p_action: b.action,
        p_leads: b.lead_ids,
        p_expected: b.expected,
        p_agent: b.agent_id ?? null,
        p_days: b.days ?? null,
        p_reason: b.reason ?? b.note ?? null,
        p_lost_reason: b.lost_reason ?? null,
        p_request: req.id,
      }),
    );
  });
  // The Do Not Contact records of an employee who has left or been
  // disabled: administrators move them to an active agent, with a reason
  // and the word TRANSFER. Records only; the block stays.
  router.get("/dnc-custody", adminOnly, async (req, res) =>
    res.json(await safeguardRpc(db, "dnc_custody_overview", { p_actor: req.user.id }, update)),
  );
  router.post("/dnc-custody/transfer", adminOnly, sensitiveLimit, async (req, res) => {
    const body = custodyBody.parse(req.body);
    res.json(
      await safeguardRpc(
        db,
        "dnc_custody_transfer",
        {
          p_actor: req.user.id,
          p_from: body.from_agent,
          p_to: body.to_agent,
          p_reason: body.reason,
          p_confirm: body.confirm,
          p_request: req.id,
        },
        update,
      ),
    );
  });
  return router;
}
