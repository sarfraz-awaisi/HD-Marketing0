import { Router } from "express";
import { z } from "zod";
import { reportLimit, sensitiveLimit } from "../middleware/rateLimit.js";
import { salesRpc } from "./sales.routes.js";
import { eachPart } from "../services/leadDistribution.js";
import { agentDay, kpiRpc, pkToday } from "../services/kpis.js";
import {
  adminLeadsQuery,
  attendanceRange,
  kpiMyQuery,
  teamAssign,
  teamReportQuery,
  uuid,
  teamAllocation,
  teamCreate,
  teamLeadChoice,
  teamMemberAdd,
  teamMove,
  teamUpdate,
} from "../utils/validators.js";
// Sales teams and Team Leads (update 098). A Team Lead keeps the
// agent role; whether someone leads a team is decided by the database on
// every call (team_led_by), never here or in the browser. Administrators
// manage teams under /api/teams (mounted behind adminOnly, and every SQL
// function checks the administrator again); a Team Lead opens My Team.

// The database's own message for its HA codes (HA400, HA403, HA404,
// HA409); anything else as every sales call, including "needs update 098"
// before the update is applied.
export async function teamRpc(db, name, args) {
  const { data, error } = await db.rpc(name, args);
  if (!error) return data;
  const custom = /^HA(\d{3})$/.exec(error.code || "");
  if (custom)
    throw Object.assign(new Error(error.message), {
      status: Number(custom[1]),
    });
  return salesRpc(
    { rpc: async () => ({ error }) },
    name,
    args,
    "098 after 097",
  );
}

// For /me: the team the signed-in agent leads now, or null. It never stops
// the CRM opening: before update 098, or if the check fails, there is no
// team and the menu has no My Team.
export async function teamContext(db, user) {
  if (user?.role !== "agent") return null;
  try {
    const { data, error } = await db.rpc("team_context", {
      p_actor: user.id,
    });
    return error ? null : data || null;
  } catch {
    return null;
  }
}

export function teamsAdminRouter(db) {
  const router = Router();
  const admin = (req, name, args = {}) =>
    teamRpc(db, name, { p_actor: req.user.id, ...args });
  router.get("/", reportLimit, async (req, res) =>
    res
      .set("Cache-Control", "no-store")
      .json(await admin(req, "team_overview")),
  );
  router.post("/", sensitiveLimit, async (req, res) => {
    const body = teamCreate.parse(req.body);
    res.status(201).json(
      await admin(req, "team_create", {
        p_name: body.name,
        p_lead: body.lead_id ?? null,
        p_request: req.id,
      }),
    );
  });
  // Lead allocation comes before /:id so "allocate" is never read as a team.
  // Any number of leads, 500 to each database call (as update 087's bulk
  // actions); a part that fails after earlier ones leaves those allocated.
  router.post("/allocate", sensitiveLimit, async (req, res) => {
    const { lead_ids, team_id } = teamAllocation.parse(req.body);
    res.json(
      await eachPart(
        (ids) =>
          admin(req, "team_allocate_leads", {
            p_leads: ids,
            p_team: team_id,
            p_request: req.id,
          }),
        lead_ids,
        "Not allocated: an earlier part stopped. Try these leads again.",
      ),
    );
  });
  // Moving an agent to another team, or out of their team: preview first
  // (apply false), then apply with the preview's token.
  router.post("/members/:agent/move", sensitiveLimit, async (req, res) => {
    const body = teamMove.parse(req.body);
    res.json(
      await admin(req, "team_member_change", {
        p_agent: uuid.parse(req.params.agent),
        p_to: body.to_team_id,
        p_apply: body.apply,
        p_token: body.token ?? null,
        p_request: req.id,
      }),
    );
  });
  router.patch("/:id", sensitiveLimit, async (req, res) => {
    const body = teamUpdate.parse(req.body);
    res.json(
      await admin(req, "team_update", {
        p_team: uuid.parse(req.params.id),
        p_name: body.name ?? null,
        p_active: body.active ?? null,
        p_request: req.id,
      }),
    );
  });
  router.put("/:id/lead", sensitiveLimit, async (req, res) =>
    res.json(
      await admin(req, "team_set_lead", {
        p_team: uuid.parse(req.params.id),
        p_agent: teamLeadChoice.parse(req.body).agent_id,
        p_request: req.id,
      }),
    ),
  );
  router.post("/:id/members", sensitiveLimit, async (req, res) =>
    res.json(
      await admin(req, "team_add_member", {
        p_team: uuid.parse(req.params.id),
        p_agent: teamMemberAdd.parse(req.body).agent_id,
        p_request: req.id,
      }),
    ),
  );
  return router;
}

// My Team, for the agent who leads a team now. Administrators and staff
// never reach it; for any other agent, and for a Team Lead asking about
// anything outside their own team, the database refuses it. Every call
// goes to the same functions administrators use, which scope a Team Lead to
// their team's leads and current members themselves; nothing here widens
// or narrows that. Read-only except Assign, and no numbers in bulk: a full
// number only through the lead's own Show number, as for every agent.
export function myTeamRouter(db) {
  const router = Router();
  router.use((req, res, next) =>
    req.user.role === "agent"
      ? next()
      : res
          .status(403)
          .json({ error: "My Team is only for the Team Lead of a team." }),
  );
  const lead = (req, name, args = {}) =>
    teamRpc(db, name, { p_actor: req.user.id, ...args });
  const noStore = (res) => res.set("Cache-Control", "no-store");
  router.get("/", async (req, res) =>
    noStore(res).json(await lead(req, "team_mine")),
  );
  // The team's leads: All leads' list, filters and pages; the database
  // replaces any team filter with the Team Lead's own team.
  router.get("/leads", reportLimit, async (req, res) => {
    const { ids: selecting, ...query } = req.query;
    const ids = z.enum(["true"]).optional().parse(selecting);
    const { import_id, page, agent, first, ...q } =
      adminLeadsQuery.parse(query);
    noStore(res).json(
      await lead(req, "admin_lead_list", {
        p_query: {
          ...q,
          ...(agent?.length > 1
            ? { agents: agent }
            : agent
              ? { agent: agent[0] }
              : {}),
          ...(import_id ? { import: import_id } : {}),
          ...(ids ? { ids: true, ...(first ? { first } : {}) } : { page }),
        },
      }),
    );
  });
  router.get("/leads/:id/history", reportLimit, async (req, res) =>
    noStore(res).json(
      await lead(req, "admin_lead_agent_history", {
        p_lead: uuid.parse(req.params.id),
      }),
    ),
  );
  router.post("/assign", sensitiveLimit, async (req, res) => {
    const body = teamAssign.parse(req.body);
    res.json(
      await lead(req, "team_assign_leads", {
        p_leads: body.lead_ids,
        p_agent: body.agent_id,
        p_request: req.id,
      }),
    );
  });
  router.get("/performance", reportLimit, async (req, res) => {
    const q = teamReportQuery.parse(req.query);
    noStore(res).json(
      await lead(req, "report_team", { p_from: q.from, p_to: q.to }),
    );
  });
  router.get("/attendance", reportLimit, async (req, res) => {
    const q = attendanceRange.parse(req.query);
    noStore(res).json(
      await lead(req, "team_attendance", { p_from: q.from, p_to: q.to }),
    );
  });
  // Each current member's Daily KPIs for one day, read-only: the facts the
  // agent's own page uses, asked for one member at a time.
  router.get("/kpis", reportLimit, async (req, res) => {
    const { day = pkToday() } = kpiMyQuery.parse(req.query);
    const team = await lead(req, "team_mine");
    const members = [];
    for (const m of team.members.filter((x) => x.active)) {
      const facts = await kpiRpc(db, "kpi_facts", {
        p_actor: req.user.id,
        p_from: day,
        p_to: day,
        p_agent: m.agent_id,
      });
      const d = agentDay(facts, m.agent_id, day);
      members.push({
        agent_id: m.agent_id,
        name: m.name,
        uid: m.uid,
        day_status: d.day_status,
        answered: d.answered,
        expected: d.expected,
        kpis: d.kpis.map((k) => ({
          id: k.id,
          title: k.title,
          frequency: k.frequency,
          answer: k.answer,
          target: k.target,
          met: k.met ?? null,
          state: k.state ?? null,
        })),
      });
    }
    noStore(res).json({ day, members });
  });
  return router;
}
