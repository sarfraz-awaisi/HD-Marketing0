import { Router } from "express";
import { z } from "zod";
import { adminOnly } from "../middleware/role.js";
import { reportLimit, sensitiveLimit } from "../middleware/rateLimit.js";
import { salesRpc } from "./sales.routes.js";
import { safeguardRpc } from "./protection.routes.js";
import { uuid } from "../utils/validators.js";

// Update 096: Smart Auto Shuffle settings and its Shadow Mode preview, for
// administrators. Nothing here moves a lead: the preview only reports which
// leads would move, to whom and why. There is no live mode.
const days = z.number().int().min(1).max(30);
export const shuffleSettings = z
  .object({
    mode: z.enum(["off", "shadow"]),
    never_worked_days: days,
    interested_days: days,
    missed_followup_days: days,
    low_priority_days: days,
    low_priority_outcomes: z
      .array(z.enum(["Busy", "Number off", "No answer"]))
      .max(3)
      .refine((v) => new Set(v).size === v.length),
    max_rotations: z.number().int().min(0).max(5),
    cooldown_hours: z.number().int().min(0).max(720),
    allow_previous_agents: z.boolean(),
    daily_cap: z.number().int().min(1).max(500),
    workload_cap: z.number().int().min(1).max(100000),
    receivers: z
      .array(
        z.object({ agent_id: uuid, percent: z.number().int().min(1).max(100) }).strict(),
      )
      .max(200),
  })
  .partial()
  .strict();
const update = "096 after 095";
const page = z.coerce.number().int().min(1).max(100000).default(1);
const previewQuery = z
  .object({ move_page: page, excluded_page: page, page_size: z.coerce.number().int().min(1).max(200).default(50) })
  .strict();
const custodyBody = z
  .object({
    from_agent: uuid,
    to_agent: uuid,
    reason: z.string().trim().min(10).max(500),
    confirm: z.literal("TRANSFER"),
  })
  .strict();
export function shuffleRouter(db) {
  const router = Router();
  router.get("/auto-shuffle/settings", adminOnly, async (req, res) =>
    res.json(await salesRpc(db, "shuffle_settings_get", { p_actor: req.user.id }, update)),
  );
  router.put("/auto-shuffle/settings", adminOnly, sensitiveLimit, async (req, res) => {
    const settings = shuffleSettings.parse(req.body);
    res.json(
      await salesRpc(
        db,
        "shuffle_settings_save",
        { p_actor: req.user.id, p_settings: settings, p_request: req.id },
        update,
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
        },
        update,
      ),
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
