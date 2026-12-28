// Administration → Claude connector → n8n (update 113): n8n on or off, the
// areas it may read, access keys and n8n's activity. Administrators only
// (mounted behind adminOnly; the database checks again). Allowing payroll
// needs the administrator's Accounts PIN unlock (X-Accounts-Unlock, as on
// the Accounts page). A key is generated here, shown once and stored only as
// its SHA-256.
import { Router } from "express";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { reportLimit, sensitiveLimit } from "../middleware/rateLimit.js";
import { digest } from "../services/accountsSecurity.js";
import { n8nConfig } from "../n8n/config.js";
import { AREA_KEYS, areaCatalog } from "../n8n/areas.js";
import { KEY_PATTERN, keyHash, keyHint } from "../n8n/index.js";

const keyId = z.string().uuid("Choose a key");
const activityQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(200).optional() })
  .strict();
const settingsBody = z
  .object({
    enabled: z.boolean(),
    areas: z.array(z.enum(AREA_KEYS)).max(AREA_KEYS.length),
    payroll_employees: z.boolean(),
    version: z.number().int().min(1),
  })
  .strict();
const address = z
  .string()
  .trim()
  .regex(
    /^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?|[0-9a-fA-F:]{2,39}(\/\d{1,3})?)$/,
    "Enter addresses like 203.0.113.7 or 203.0.113.0/24",
  );
const keyBody = z
  .object({
    label: z
      .string()
      .trim()
      .min(1, "Name the key")
      .max(60)
      .regex(/^[\p{L}\p{N} ._()-]+$/u, "Use letters, numbers and spaces"),
    days: z.number().int().min(1).max(180),
    allowed_ips: z.array(address).max(10).optional(),
  })
  .strict();

async function rpc(db, name, args) {
  const { data, error } = await db.rpc(name, args);
  if (!error) return data;
  const fail = (message, status, code) =>
    Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
  if (error.code === "42501") throw fail("Administrator access required", 403);
  if (error.code === "PT423")
    throw fail(
      "Enter your Accounts PIN to allow payroll for n8n.",
      423,
      "ACCOUNTS_UNLOCK_REQUIRED",
    );
  if (error.code === "P0002") throw fail(error.message || "Not found", 404);
  if (error.code === "40001")
    throw fail(
      "Someone else changed the n8n settings. Reload the page and try again.",
      409,
    );
  if (error.code === "22023" && error.message) throw fail(error.message, 400);
  if (["PGRST202", "42883"].includes(error.code))
    throw fail("The n8n connector needs CRM database update 113.", 503);
  throw fail("n8n connector request failed", 500);
}

const newKey = () => {
  const key = "hdk_n8n_" + randomBytes(32).toString("base64url");
  if (!KEY_PATTERN.test(key)) throw new Error("Key generation failed");
  return { key, hint: keyHint(key), hash: keyHash(key) };
};

export function n8nAdminRouter(db, options = {}) {
  const router = Router();
  const config = () => {
    try {
      return options.n8n ?? n8nConfig(process.env);
    } catch {
      return { enabled: false };
    }
  };
  router.get("/", reportLimit, async (req, res) => {
    const c = config();
    const overview = c.enabled
      ? await rpc(db, "n8n_overview", { p_actor: req.user.id })
      : null;
    res.set("Cache-Control", "no-store").json({
      server_enabled: Boolean(c.enabled),
      server_url: c.enabled ? c.resource : null,
      api_url: c.enabled ? c.publicUrl + "/api/n8n/v1" : null,
      catalog: areaCatalog(),
      ...(overview ?? {}),
    });
  });
  router.get("/activity", reportLimit, async (req, res) => {
    const q = activityQuery.parse(req.query);
    res.json(
      await rpc(db, "n8n_activity_page", {
        p_actor: req.user.id,
        p_limit: q.limit ?? 50,
      }),
    );
  });
  router.put("/settings", sensitiveLimit, async (req, res) => {
    const body = settingsBody.parse(req.body);
    res.json(
      await rpc(db, "n8n_settings_save", {
        p_actor: req.user.id,
        p_enabled: body.enabled,
        p_areas: body.areas,
        p_payroll_employees: body.payroll_employees,
        p_version: body.version,
        p_session: digest(req.headers.authorization || ""),
        p_unlock: digest(req.get("X-Accounts-Unlock") || ""),
        p_request: req.id,
      }),
    );
  });
  router.post("/keys", sensitiveLimit, async (req, res) => {
    const body = keyBody.parse(req.body);
    const made = newKey();
    const result = await rpc(db, "n8n_key_create", {
      p_actor: req.user.id,
      p_label: body.label,
      p_hint: made.hint,
      p_key_hash: made.hash,
      p_days: body.days,
      p_allowed_ips: body.allowed_ips ?? [],
      p_request: req.id,
    });
    // The only time the key is ever shown.
    res
      .status(201)
      .set("Cache-Control", "no-store")
      .json({ ...result, key: made.key });
  });
  router.post("/keys/:id/rotate", sensitiveLimit, async (req, res) => {
    const id = keyId.parse(req.params.id);
    const made = newKey();
    const result = await rpc(db, "n8n_key_rotate", {
      p_actor: req.user.id,
      p_key: id,
      p_hint: made.hint,
      p_key_hash: made.hash,
      p_request: req.id,
    });
    res
      .status(201)
      .set("Cache-Control", "no-store")
      .json({ ...result, key: made.key });
  });
  router.post("/keys/:id/revoke", sensitiveLimit, async (req, res) => {
    const id = keyId.parse(req.params.id);
    res.json(
      await rpc(db, "n8n_key_revoke", {
        p_actor: req.user.id,
        p_key: id,
        p_request: req.id,
      }),
    );
  });
  return router;
}
