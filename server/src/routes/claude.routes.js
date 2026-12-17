// Administration → Claude connector (update 106): who has connected Claude,
// what it was asked, and Disconnect. Administrators only (mounted behind
// adminOnly; the database checks again). Read-only apart from Disconnect.
import { Router } from "express";
import { z } from "zod";
import { reportLimit, sensitiveLimit } from "../middleware/rateLimit.js";
import { mcpConfig } from "../mcp/config.js";

const grantId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{10,100}$/, "Choose a connection");
const activityQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(200).optional() })
  .strict();

async function rpc(db, name, args) {
  const { data, error } = await db.rpc(name, args);
  if (!error) return data;
  if (error.code === "42501")
    throw Object.assign(new Error("Administrator access required"), {
      status: 403,
    });
  if (error.code === "P0002")
    throw Object.assign(new Error("This connection was already disconnected"), {
      status: 404,
    });
  if (["PGRST202", "42883"].includes(error.code))
    throw Object.assign(
      new Error("The Claude connector needs CRM database update 106."),
      { status: 503 },
    );
  throw Object.assign(new Error("Claude connector request failed"), {
    status: 500,
  });
}

export function claudeAdminRouter(db, options = {}) {
  const router = Router();
  router.get("/", reportLimit, async (req, res) => {
    let config;
    try {
      config = options.mcp ?? mcpConfig(process.env);
    } catch {
      config = { enabled: false };
    }
    const connections = config.enabled
      ? await rpc(db, "mcp_connections", { p_actor: req.user.id })
      : [];
    res.json({
      enabled: Boolean(config.enabled),
      server_url: config.enabled ? config.resource : null,
      connection_days: config.enabled ? config.connectionDays : null,
      connections,
    });
  });
  router.get("/activity", reportLimit, async (req, res) => {
    const q = activityQuery.parse(req.query);
    res.json(
      await rpc(db, "mcp_activity_page", {
        p_actor: req.user.id,
        p_limit: q.limit ?? 50,
      }),
    );
  });
  router.post(
    "/connections/:id/disconnect",
    sensitiveLimit,
    async (req, res) => {
      const id = grantId.parse(req.params.id);
      res.json(
        await rpc(db, "mcp_connection_revoke", {
          p_actor: req.user.id,
          p_grant_id: id,
          p_request: req.id,
        }),
      );
    },
  );
  return router;
}
