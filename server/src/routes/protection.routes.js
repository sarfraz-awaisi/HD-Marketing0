import { Router } from "express";
import { adminOnly } from "../middleware/role.js";
import {
  contactBlockBody,
  contactBlockClear,
  contactBlocksQuery,
  protectBody,
  protectionListQuery,
  protectionReview,
  unprotectBody,
  uuid,
} from "../utils/validators.js";
// Update 095: the protected Lead pipeline, Do Not Contact and follow-up
// history. The database checks the user, the lead's owner and the evidence
// on every call; these routes only shape requests and errors. Nothing here
// moves a lead.
const doNotContact =
  "This customer asked not to be contacted (Do Not Contact).";
// Errors whose database message is written for users (update 095's own).
export async function safeguardRpc(db, name, args, update = "095 after 094") {
  const { data, error } = await db.rpc(name, args);
  if (!error) return data;
  const missing = ["PGRST202", "PGRST205", "42883", "42P01", "42703"].includes(
    error.code,
  );
  const status = missing
    ? 503
    : {
        42501: 403,
        P0002: 404,
        23505: 409,
        HC451: 409,
        22023: 400,
        23514: 400,
      }[error.code] || 503;
  throw Object.assign(
    new Error(
      missing
        ? `This feature needs CRM database update ${update}.`
        : status === 403
          ? "Access denied"
          : status === 503
            ? "The request could not be completed. Please try again."
            : error.message || "Check the details and try again.",
    ),
    { status },
  );
}
// A database refusal because of Do Not Contact, for routes that otherwise
// report a generic failure (calls, assignment): the error to throw, or null.
export function contactBlockError(error) {
  if (!error) return null;
  if (error.code === "HC451")
    return Object.assign(new Error(error.message || doNotContact), {
      status: 409,
    });
  if (/asked not to be contacted/.test(error.message || ""))
    return Object.assign(new Error(error.message), { status: 409 });
  return null;
}
export function protectionRouter(db) {
  const router = Router();
  // A lead's protection and Do Not Contact, for its page: administrators,
  // or the agent the lead is assigned to.
  router.get("/leads/:id/safeguards", async (req, res) =>
    res.set("Cache-Control", "no-store").json(
      await safeguardRpc(db, "lead_safeguards", {
        p_actor: req.user.id,
        p_lead: uuid.parse(req.params.id),
      }),
    ),
  );
  // The lead's agent adds it to My Lead Pipeline, optionally with a note
  // (saved as their lead note). Refused with the reason when the evidence
  // is missing; the note is kept.
  router.post("/leads/:id/protect", async (req, res) => {
    if (req.user.role !== "agent")
      return res.status(403).json({
        error:
          "Only the agent the lead is assigned to can add it to their pipeline",
      });
    const { note } = protectBody.parse(req.body || {});
    const result = await safeguardRpc(db, "lead_protect", {
      p_actor: req.user.id,
      p_lead: uuid.parse(req.params.id),
      p_note: note || null,
      p_request: req.id,
    });
    if (!result.protected)
      return res
        .status(422)
        .json({ error: result.reason, note_saved: !!result.note_saved });
    res.json(result);
  });
  router.post("/leads/:id/unprotect", async (req, res) => {
    if (req.user.role !== "agent")
      return res.status(403).json({ error: "Access denied" });
    const { reason } = unprotectBody.parse(req.body || {});
    res.json(
      await safeguardRpc(db, "lead_unprotect", {
        p_actor: req.user.id,
        p_lead: uuid.parse(req.params.id),
        p_reason: reason || null,
        p_request: req.id,
      }),
    );
  });
  // The customer asked not to be contacted: the lead's agent or an
  // administrator. Only an administrator clears it.
  router.post("/leads/:id/do-not-contact", async (req, res) => {
    const { reason } = contactBlockBody.parse(req.body);
    res.status(201).json(
      await safeguardRpc(db, "contact_block_record", {
        p_actor: req.user.id,
        p_lead: uuid.parse(req.params.id),
        p_reason: reason,
        p_request: req.id,
      }),
    );
  });
  router.get("/followups/:id/history", async (req, res) =>
    res.set("Cache-Control", "no-store").json(
      await safeguardRpc(db, "followup_history", {
        p_actor: req.user.id,
        p_followup: uuid.parse(req.params.id),
      }),
    ),
  );
  // A protection's history: administrators, or its agent.
  router.get("/protections/:id/history", async (req, res) =>
    res.set("Cache-Control", "no-store").json(
      await safeguardRpc(db, "protection_history", {
        p_actor: req.user.id,
        p_protection: uuid.parse(req.params.id),
      }),
    ),
  );
  // Administrators: every agent's protected leads and their reviews.
  router.get("/protections/overview", adminOnly, async (req, res) =>
    res
      .set("Cache-Control", "no-store")
      .json(
        await safeguardRpc(db, "protection_overview", { p_actor: req.user.id }),
      ),
  );
  router.get("/protections", adminOnly, async (req, res) =>
    res.set("Cache-Control", "no-store").json(
      await safeguardRpc(db, "protection_list", {
        p_actor: req.user.id,
        p_query: protectionListQuery.parse(req.query),
      }),
    ),
  );
  router.post("/protections/:id/review", adminOnly, async (req, res) => {
    const body = protectionReview.parse(req.body);
    res.json(
      await safeguardRpc(db, "protection_review", {
        p_actor: req.user.id,
        p_protection: uuid.parse(req.params.id),
        p_action: body.action,
        p_reason: body.reason,
        p_review_after: body.review_after || null,
        p_request: req.id,
      }),
    );
  });
  router.get("/contact-blocks", adminOnly, async (req, res) =>
    res.set("Cache-Control", "no-store").json(
      await safeguardRpc(db, "contact_blocks_page", {
        p_actor: req.user.id,
        p_query: contactBlocksQuery.parse(req.query),
      }),
    ),
  );
  router.post("/contact-blocks/:id/clear", adminOnly, async (req, res) => {
    const { reason } = contactBlockClear.parse(req.body);
    res.json(
      await safeguardRpc(db, "contact_block_clear", {
        p_actor: req.user.id,
        p_block: uuid.parse(req.params.id),
        p_reason: reason,
        p_request: req.id,
      }),
    );
  });
  return router;
}
