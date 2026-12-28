import { leadManagementRpc } from "../services/leadManagement.js";
import {
  eraseAnswer,
  eraseRpc,
  eraseReviewRpc,
  pendingErasedFiles,
} from "../services/leadErasure.js";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { adminOnly } from "../middleware/role.js";
import { contactBlockError, protectionRouter } from "./protection.routes.js";
import { receivingRefusal } from "../utils/receiving.js";
import { shuffleRouter } from "./shuffle.routes.js";
import {
  exportLimit,
  importLimit,
  reportLimit,
  sensitiveLimit,
} from "../middleware/rateLimit.js";
import { audit } from "../middleware/auditLogger.js";
import {
  uuid,
  followUpChangeReason,
  schemas,
  leadCreate,
  agentLeadCreate,
  listQuery,
  leadUpdate,
  agentLeadUpdate,
  dealCreate,
  dealUpdate,
  manualCall,
  followUpOutcome,
  phoneRevealQuery,
  bulkAssignment,
  callOutcome,
  agentLeadsQuery,
  pipelineAgentsQuery,
  agentPipelineQuery,
  pipelineExportQuery,
  adminLeadsQuery,
  unassignedAssignment,
  selectedAssignment,
  leadDistribution,
  agentMovedQuery,
  autoAssignPreview,
  autoAssignSave,
  autoAssignState,
  receiverException,
  leadIds,
  manyLeadIds,
  erasePreviewIds,
  auditQuery,
  leadName,
} from "../utils/validators.js";
import {
  auditKinds,
  auditMatches,
  auditModules,
  presentAuditEntry,
} from "../services/auditHistory.js";
import { normalizePhone, csvCell } from "../utils/phoneMask.js";
import { callingProvider, callCapabilities } from "../services/cloudCalling.js";
import { assign } from "../services/leadAssignment.js";
import {
  distributeByQuotas,
  distributeInParts,
  receivingCheck,
  eachPart,
  partSize,
  wholeRounds,
} from "../services/leadDistribution.js";
import { importLeadFile, fileRpc } from "../services/importFiles.js";
import { autoAssignRpc, runAutoAssign } from "../services/autoAssign.js";
import { documentsRouter } from "./documents.routes.js";
import { accountsRouter } from "./accounts.routes.js";
import { securityRouter } from "./security.routes.js";
import { salesRouter, salesRpc } from "./sales.routes.js";
import {
  attendanceRouter,
  attendanceAdminRouter,
  attendanceRpc,
} from "./attendance.routes.js";
import { payrollAdminRouter, payrollSelfRouter } from "./payroll.routes.js";
import { claudeAdminRouter } from "./claude.routes.js";
import { n8nAdminRouter } from "./n8n.routes.js";
import { employeesAdminRouter } from "./employees.routes.js";
import { shiftsAdminRouter } from "./shifts.routes.js";
import { tasksRouter, tasksAdminRouter } from "./tasks.routes.js";
import { kpisRouter } from "./kpis.routes.js";
import { leadExportRouter } from "./leadExport.routes.js";
import { dealersRouter } from "./dealers.routes.js";
import { reportDrilldownRouter } from "./reportDrilldown.routes.js";
import { leadContacts } from "../services/phoneAccess.js";
import {
  exportTemperatures,
  pipelineExportColumns,
  pipelineExportLeads,
  pipelineExportSheet,
  pipelineTotals,
  pkToday,
  withDetails,
} from "../services/pipelineExport.js";
import { sendSheet } from "../utils/spreadsheet.js";
import { excelTable } from "../utils/excelTable.js";
import { phoneCountries } from "../utils/internationalPhone.js";
import { dashboardSnapshot } from "../services/dashboard.js";
import {
  callFollowUpNotes,
  enrichTimeline,
  scheduleFollowUp,
  unscheduledFollowUps,
} from "../services/leadActivity.js";
import {
  agentWorkspaces,
  earlierWorkRefusal,
  shownStates,
  workspaceLeads,
  workspaceReady,
  workspaceRecords,
} from "../services/leadWorkspace.js";
import { inventoryRouter } from "./inventory.routes.js";
import { sheetsAdminRouter } from "./sheets.routes.js";
import { myTeamRouter, teamContext, teamsAdminRouter } from "./teams.routes.js";
import { leadInquiries } from "../services/sheetsImport.js";
const portalNames = { admin: "Admin", agent: "Agent", staff: "Staff" };
export function unwrap(r) {
  if (r.error)
    throw Object.assign(new Error("Database operation failed"), {
      status:
        r.error.code === "23505"
          ? 409
          : r.error.code === "42501"
            ? 403
            : r.error.code === "P0002"
              ? 404
              : 400,
      code: r.error.code,
    });
  return r.data;
}
export async function ownedLead(db, user, id) {
  uuid.parse(id);
  let q = db.from("leads").select("*").eq("id", id);
  if (user.role !== "admin") q = q.eq("assigned_agent", user.id);
  const row = unwrap(await q.maybeSingle());
  if (!row || row.deleted_at)
    throw Object.assign(new Error("Record not found"), { status: 404 });
  return row;
}
export function crmRouter(db, options = {}) {
  const router = Router();
  router.use("/documents", documentsRouter(db));
  router.use(accountsRouter(db, options));
  router.use(securityRouter(db));
  // Before the sales router's /reports/:type. Administrators and agents
  // (their own numbers, update 051); staff never reach it.
  router.use("/reports/drilldown", reportDrilldownRouter(db));
  // Update 095: protected Lead pipeline, Do Not Contact, follow-up history.
  router.use(protectionRouter(db));
  router.use(shuffleRouter(db));
  router.use(salesRouter(db));
  // Salary & payroll (update 105): before the attendance routers they sit in.
  router.use("/attendance/salary", payrollSelfRouter(db));
  router.use("/admin/attendance/payroll", adminOnly, payrollAdminRouter(db));
  // Administration → Claude connector (update 106).
  router.use("/admin/claude", adminOnly, claudeAdminRouter(db, options));
  // Its n8n tab (update 113), separate from the Claude connector.
  router.use("/admin/n8n", adminOnly, n8nAdminRouter(db, options));
  router.use("/attendance", attendanceRouter(db));
  router.use("/admin/attendance/shifts", adminOnly, shiftsAdminRouter(db));
  router.use("/admin/attendance", adminOnly, attendanceAdminRouter(db));
  router.use("/tasks", tasksRouter(db));
  // Daily KPIs (update 070), in place of Team targets and My targets.
  router.use("/kpis", kpisRouter(db));
  // Lead export file by file (update 073), before /leads/:id.
  router.use("/leads/export", adminOnly, leadExportRouter(db));
  router.use("/admin/tasks", adminOnly, tasksAdminRouter(db));
  router.use("/dealers", dealersRouter(db));
  router.use("/admin", adminOnly, employeesAdminRouter(db));
  router.use("/integrations/sheets", adminOnly, sheetsAdminRouter(db));
  // Update 098: sales teams for administrators; My Team for Team Leads.
  router.use("/teams", adminOnly, teamsAdminRouter(db));
  router.use("/my-team", myTeamRouter(db));
  router.use(inventoryRouter(db));
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  });
  const mutate = async (req, table, id, data) =>
    unwrap(
      await db.rpc("crm_mutate", {
        p_table: table,
        p_id: id || null,
        p_data: data,
        p_actor: req.user.id,
        p_request: req.id,
      }),
    );
  // Update 095: the same change through crm_mutate, with its reason.
  const followUpChange = async (req, id, data, change) => {
    const result = await db.rpc("followup_change", {
      p_actor: req.user.id,
      p_followup: id,
      p_data: data,
      p_reason: change.change_reason,
      p_note: change.change_note || null,
      p_request: req.id,
    });
    if (["PGRST202", "42883"].includes(result.error?.code))
      throw Object.assign(
        new Error("Follow-up reasons need CRM database update 095 after 094."),
        { status: 503 },
      );
    return unwrap(result);
  };
  router.get("/me", async (req, res) => {
    const { portal } = z
      .object({ portal: z.enum(["agent", "admin", "staff"]).optional() })
      .strict()
      .parse(req.query);
    if (portal && req.user.role !== portal)
      return res.status(403).json({
        error: `This account cannot sign in to the ${portalNames[portal]} portal. Choose the correct portal for your account.`,
      });
    res.json({
      ...req.user,
      email: req.authUser.email,
      mfa_required: req.mfa.required,
      mfa_enrolled: req.mfa.enrolled,
      mfa_reset_pending: req.mfa.reset_pending,
      // Update 098: the team the agent leads now, for My Team in the menu;
      // null for everyone else. The server checks it again on every call.
      team: await teamContext(db, req.user),
    });
  });
  // Update 047: the signed-in employee's department, job title and shift.
  router.get("/profile", async (req, res) =>
    res.json(
      await attendanceRpc(
        db,
        "employee_me",
        { p_actor: req.user.id },
        "Profiles need CRM database update 047 after 046.",
      ),
    ),
  );
  router.get("/call-capabilities", (_req, res) => res.json(callCapabilities()));
  router.get("/users", adminOnly, async (req, res) =>
    res.json(
      unwrap(await db.from("profiles").select("*").order("name"))
        .filter((user) => !user.deleted_at)
        .map(({ id, uid, name, role, active }) => ({
          id,
          uid,
          name,
          role,
          active,
        })),
    ),
  );
  router.patch("/users/:id", adminOnly, async (req, res) => {
    res.status(403).json({
      error:
        "Manage accounts from the Accounts page after unlocking it with your PIN.",
    });
  });
  router.get("/reminders", async (req, res) =>
    res.json(
      unwrap(
        await db
          .from("reminders")
          .select(
            "*,followups!inner(lead_id,leads!inner(lead_no,name,assigned_agent,deleted_at))",
          )
          .eq("agent_id", req.user.id)
          .is("read_at", null)
          .is("followups.leads.deleted_at", null)
          .order("created_at", { ascending: false })
          .limit(100),
      ),
    ),
  );
  router.patch("/reminders/:id", async (req, res) =>
    res.json(
      unwrap(
        await db
          .from("reminders")
          .update({ read_at: new Date().toISOString() })
          .eq("id", uuid.parse(req.params.id))
          .eq("agent_id", req.user.id)
          .select("id"),
      ),
    ),
  );
  router.post("/leads", adminOnly, async (req, res) => {
    const { phone, ...data } = leadCreate.parse(req.body);
    res.status(201).json(
      await leadManagementRpc(db, "create_lead", {
        p_data: data,
        p_phone: normalizePhone(phone),
        p_actor: req.user.id,
        p_request: req.id,
      }),
    );
  });
  // Update 111: an agent adds a lead; it is theirs from the start.
  router.post("/my-leads", async (req, res) => {
    if (req.user.role !== "agent")
      return res.status(403).json({ error: "Agent access required" });
    const { phone, ...data } = agentLeadCreate.parse(req.body);
    const lead = await leadManagementRpc(db, "agent_create_lead", {
      p_data: data,
      p_phone: normalizePhone(phone),
      p_actor: req.user.id,
      p_request: req.id,
    }).catch((error) => {
      if (error.status === 503 && /^Lead management needs/.test(error.message))
        error.message = "Adding leads needs CRM database update 111.";
      throw error;
    });
    res.status(201).json(lead);
  });
  router.post(
    "/leads/import",
    adminOnly,
    sensitiveLimit,
    importLimit,
    upload.single("file"),
    async (req, res) => res.json(await importLeadFile(db, req)),
  );
  router.get("/lead-imports", async (req, res) => {
    const q = z
      .object({
        page: listQuery.shape.page,
        limit: listQuery.shape.limit,
        search: z.string().max(100).optional(),
      })
      .strict()
      .parse(req.query);
    res.json(
      await fileRpc(db, "lead_imports_page", {
        p_actor: req.user.id,
        p_page: q.page,
        p_limit: q.limit,
        p_search: q.search || "",
      }),
    );
  });
  router.get("/lead-imports/:id", async (req, res) => {
    const result = await fileRpc(db, "lead_import_summary", {
      p_import: uuid.parse(req.params.id),
      p_actor: req.user.id,
    });
    if (!result)
      throw Object.assign(new Error("File not found"), { status: 404 });
    res.json(result);
  });
  router.post(
    "/lead-imports/:id/assign",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      const { agent_id } = z
        .object({ agent_id: uuid })
        .strict()
        .parse(req.body);
      res.json(
        await fileRpc(db, "assign_lead_import", {
          p_import: uuid.parse(req.params.id),
          p_agent: agent_id,
          p_actor: req.user.id,
          p_request: req.id,
        }),
      );
    },
  );
  const deleteReason = z.string().trim().min(3).max(300);
  router.post(
    "/leads/delete-preview",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      const body = z
        .union([
          z.object({ lead_ids: manyLeadIds }).strict(),
          z.object({ import_id: uuid }).strict(),
        ])
        .parse(req.body);
      const preview = (leads) =>
        leadManagementRpc(db, "lead_delete_preview", {
          p_actor: req.user.id,
          p_leads: leads,
          p_import: body.import_id || null,
        });
      // Update 087: any number of selected leads, 500 to each call.
      res.json(
        body.lead_ids
          ? await eachPart(preview, body.lead_ids)
          : await preview(null),
      );
    },
  );
  router.get("/leads/deleted", adminOnly, sensitiveLimit, async (req, res) => {
    const q = z
      .object({
        page: listQuery.shape.page,
        limit: listQuery.shape.limit,
        search: z.string().max(100).default(""),
      })
      .strict()
      .parse(req.query);
    res.json(
      await leadManagementRpc(db, "deleted_leads_page", {
        p_actor: req.user.id,
        p_page: q.page,
        p_limit: q.limit,
        p_search: q.search,
      }),
    );
  });
  // Update 071: every deleted lead the search matches (up to 2,000), for
  // "Select all matching deleted leads".
  router.get(
    "/leads/deleted/selection",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      const q = z
        .object({ search: z.string().max(100).default("") })
        .strict()
        .parse(req.query);
      res.set("Cache-Control", "no-store").json(
        await eraseReviewRpc(db, "deleted_lead_ids", {
          p_actor: req.user.id,
          p_search: q.search,
        }),
      );
    },
  );
  // Update 071: what Delete instantly would erase now, checked fresh before
  // the administrator confirms. Erasing checks every lead again.
  router.post(
    "/leads/erase/preview",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      z.object({}).strict().parse(req.query);
      const body = z
        .object({ lead_ids: erasePreviewIds })
        .strict()
        .parse(req.body);
      res.set("Cache-Control", "no-store").json(
        await eraseReviewRpc(db, "erase_deleted_leads_preview", {
          p_actor: req.user.id,
          p_lead_ids: body.lead_ids,
        }),
      );
    },
  );
  router.post("/leads/delete", adminOnly, sensitiveLimit, async (req, res) => {
    z.object({}).strict().parse(req.query);
    const body = z
      .object({ lead_ids: manyLeadIds, reason: deleteReason })
      .strict()
      .parse(req.body);
    // Update 087: any number of leads, 500 to each call.
    res.json(
      await eachPart(
        (part) =>
          leadManagementRpc(db, "delete_leads", {
            p_lead_ids: part,
            p_actor: req.user.id,
            p_reason: body.reason,
            p_request: req.id,
          }),
        body.lead_ids,
        "Not deleted: the CRM could not finish. Select it and delete it again.",
      ),
    );
  });
  router.post("/leads/restore", adminOnly, sensitiveLimit, async (req, res) => {
    z.object({}).strict().parse(req.query);
    const body = z.object({ lead_ids: leadIds }).strict().parse(req.body);
    res.json(
      await leadManagementRpc(db, "restore_leads", {
        p_lead_ids: body.lead_ids,
        p_actor: req.user.id,
        p_request: req.id,
      }),
    );
  });
  // Delete instantly (update 069): leads already in Deleted leads are erased
  // now, with every record, and cannot be restored.
  router.post("/leads/erase", adminOnly, sensitiveLimit, async (req, res) => {
    z.object({}).strict().parse(req.query);
    const body = z.object({ lead_ids: leadIds }).strict().parse(req.body);
    const result = await eraseRpc(db, "erase_deleted_leads", {
      p_lead_ids: body.lead_ids,
      p_actor: req.user.id,
      p_request: req.id,
    });
    res.json(await eraseAnswer(db, result));
  });
  // Update 071: how many erased leads' files still wait to be removed from
  // Storage (counts only), for checking after an answer was lost.
  router.get(
    "/leads/erase/storage",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      z.object({}).strict().parse(req.query);
      const pending = await pendingErasedFiles(db);
      if (!pending)
        throw Object.assign(
          new Error("The storage clean-up queue could not be checked."),
          { status: 503 },
        );
      res.set("Cache-Control", "no-store").json({ pending });
    },
  );
  router.delete(
    "/lead-imports/:id",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      z.object({}).strict().parse(req.query);
      const body = z
        .object({
          mode: z.enum(["file_only", "file_and_leads"]),
          reason: deleteReason,
        })
        .strict()
        .parse(req.body);
      res.json(
        await leadManagementRpc(db, "delete_lead_import", {
          p_import: uuid.parse(req.params.id),
          p_actor: req.user.id,
          p_mode: body.mode,
          p_reason: body.reason,
          p_request: req.id,
        }),
      );
    },
  );
  router.get(
    "/deleted-lead-imports",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      z.object({}).strict().parse(req.query);
      res.json(
        await leadManagementRpc(db, "deleted_imports_page", {
          p_actor: req.user.id,
        }),
      );
    },
  );
  router.post(
    "/lead-imports/:id/restore",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      z.object({}).strict().parse(req.query);
      z.object({}).strict().parse(req.body);
      res.json(
        await leadManagementRpc(db, "restore_lead_import", {
          p_import: uuid.parse(req.params.id),
          p_actor: req.user.id,
          p_request: req.id,
        }),
      );
    },
  );
  // Delete instantly (update 069): the leads a deleted file moved to Deleted
  // leads, erased now; the file can no longer be restored.
  router.post(
    "/lead-imports/:id/erase",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      z.object({}).strict().parse(req.query);
      z.object({}).strict().parse(req.body);
      const result = await eraseRpc(db, "erase_deleted_import", {
        p_import: uuid.parse(req.params.id),
        p_actor: req.user.id,
        p_request: req.id,
      });
      res.json(await eraseAnswer(db, result));
    },
  );
  router.post(
    "/leads/assign-bulk",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      z.object({}).strict().parse(req.query);
      const body = bulkAssignment.parse(req.body);
      res.json(
        await leadManagementRpc(db, "assign_leads_bulk", {
          p_lead_ids: body.lead_ids,
          p_actor: req.user.id,
          p_mode: body.mode,
          p_agent: body.agent_id || null,
          p_request: req.id,
        }),
      );
    },
  );
  router.patch(
    "/leads/:id/phone",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      z.object({}).strict().parse(req.query);
      const { phone } = z
        .object({ phone: z.string().min(10).max(30) })
        .strict()
        .parse(req.body);
      await leadManagementRpc(db, "update_lead_phone", {
        p_lead: uuid.parse(req.params.id),
        p_phone: normalizePhone(phone),
        p_actor: req.user.id,
        p_request: req.id,
      });
      res.status(204).end();
    },
  );
  // Returns lead IDs only: an expensive count-and-filter search, limited like
  // reports so distributing a batch to many agents leaves room for changes.
  // An agent's own leads (update 052): Assigned leads, or the Lead pipeline
  // of leads with an answered call. Search, filters, counts and pages are
  // worked out in the database across every page; the database refuses
  // anyone but an active agent. Numbers are shown as in the leads list.
  // Update 065: the country filter, refused by lists from before 065.
  // Update 108: so is the date filter, by lists from before 108.
  const countryRefusal = (q, refusal, error) => {
    const needs =
      q.from || q.to
        ? "The date filter needs CRM database update 108 after 107."
        : q.country &&
          "The Country filter needs CRM database update 065 after 064.";
    return needs && error.message === refusal
      ? Object.assign(new Error(needs), { status: 503 })
      : error;
  };
  // The countries a lead's number can be from, for the Country filter
  // (update 065): every country the phone-number library knows.
  router.get("/phone-countries", (req, res) =>
    res
      .set("Cache-Control", "private, max-age=3600")
      .json({ countries: phoneCountries() }),
  );
  router.get("/my-leads", async (req, res) => {
    if (req.user.role !== "agent")
      return res.status(403).json({ error: "Agent access required" });
    const { import_id, ...q } = agentLeadsQuery.parse(req.query);
    if (
      import_id &&
      !(await fileRpc(db, "lead_import_summary", {
        p_import: import_id,
        p_actor: req.user.id,
      }))
    )
      throw Object.assign(new Error("File not found"), { status: 404 });
    const result = await salesRpc(
      db,
      "agent_lead_list",
      {
        p_actor: req.user.id,
        p_query: { ...q, ...(import_id ? { import: import_id } : {}) },
      },
      "053 after 052",
    ).catch((error) => {
      throw countryRefusal(q, "Choose valid lead filters", error);
    });
    // Update 055: My pipeline and Personally contacted, and who recorded
    // the latest answered call of each lead on the page when it was not
    // the agent. Before 055 the pipeline shows as it did.
    let attribution = null;
    if (result.view === "pipeline") {
      const { data, error } = await db.rpc("agent_pipeline_attribution", {
        p_actor: req.user.id,
        p_leads: result.data.map((row) => row.id),
      });
      if (!error) attribution = data;
      else if (!["PGRST202", "42883"].includes(error.code))
        throw Object.assign(
          new Error("The pipeline could not be loaded. Please try again."),
          { status: 503 },
        );
    }
    const rows = await leadContacts(db, req, result.data);
    res.set("Cache-Control", "no-store").json({
      ...result,
      ...(attribution && {
        pipeline_counts: {
          pipeline: attribution.pipeline,
          personally_contacted: attribution.personally_contacted,
        },
      }),
      data: attribution
        ? rows.map((row) => ({
            ...row,
            answered_by: attribution.answered_by[row.id] || null,
          }))
        : rows,
    });
  });
  // Update 093: the leads an agent called themselves that are no longer
  // theirs, with only the agent's own calls, outcome, temperature and note
  // (no phone number, nothing of whoever has them now).
  router.get("/my-leads/moved", async (req, res) => {
    if (req.user.role !== "agent")
      return res.status(403).json({ error: "Agent access required" });
    const q = agentMovedQuery.parse(req.query);
    res
      .set("Cache-Control", "no-store")
      .json(
        await salesRpc(
          db,
          "agent_moved_leads",
          { p_actor: req.user.id, p_query: q },
          "093 after 092",
        ),
      );
  });
  // Administrators' Lead pipeline, agent by agent (update 055): the agents
  // with their numbers, then one agent's pipeline, or the leads the agent
  // spoke to that are now someone else's. The database checks the
  // administrator again and works out who spoke to each lead.
  router.get("/pipeline/agents", adminOnly, async (req, res) => {
    const q = pipelineAgentsQuery.parse(req.query);
    res
      .set("Cache-Control", "no-store")
      .json(
        await salesRpc(
          db,
          "admin_pipeline_agents",
          { p_actor: req.user.id, p_query: q },
          "055 after 054",
        ),
      );
  });
  router.get("/pipeline/agents/:agent", adminOnly, async (req, res) => {
    const agent = uuid.parse(req.params.agent);
    const q = agentPipelineQuery.parse(req.query);
    const result = await salesRpc(
      db,
      "admin_agent_pipeline",
      { p_actor: req.user.id, p_agent: agent, p_query: q },
      "055 after 054",
    ).catch((error) => {
      throw countryRefusal(q, "Choose valid pipeline filters", error);
    });
    res.set("Cache-Control", "no-store").json({
      ...result,
      data: await leadContacts(db, req, result.data),
    });
  });
  // Lead pipeline export: every agent's Hot, Warm or Cold leads, as the
  // pipeline counts them, with every detail of each lead's page, in one CSV
  // or Excel file. Contact numbers are shown and recorded as in every lead
  // list, and the export itself is recorded in Audit history before the
  // file is sent.
  const pipelineRpc = (req) => (name, args) =>
    salesRpc(db, name, { p_actor: req.user.id, ...args }, "055 after 054");
  router.get("/pipeline/export/summary", adminOnly, async (req, res) => {
    const { agents, totals } = await pipelineTotals(pipelineRpc(req));
    res
      .set("Cache-Control", "no-store")
      .json({ agents: agents.length, ...totals });
  });
  router.get(
    "/pipeline/export",
    adminOnly,
    sensitiveLimit,
    exportLimit,
    async (req, res) => {
      const q = pipelineExportQuery.parse(req.query);
      const label = exportTemperatures[q.temperature];
      const leads = await pipelineExportLeads(pipelineRpc(req), q.temperature);
      if (!leads.length)
        throw Object.assign(
          new Error(`There are no ${label.toLowerCase()} leads to export.`),
          { status: 404 },
        );
      const rows = await withDetails(db, req, leads);
      await audit(db, req, "pipeline.exported", "leads", null, {
        temperature: q.temperature,
        format: q.format,
        leads: rows.length,
        agents: new Set(rows.map((r) => r.agent.id)).size,
      });
      res.set("Cache-Control", "no-store");
      const name = `hd-pipeline-${q.temperature}-leads-${pkToday()}`;
      // Excel as the lead export lays it out (update 074): a frozen heading
      // row with AutoFilter, the same widths and wrapping. The rows are the
      // same either way.
      if (q.format === "xlsx")
        return res
          .type(
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          )
          .attachment(name + ".xlsx")
          .send(
            excelTable({
              sheet: `${label} leads`,
              rows: pipelineExportSheet(rows),
              columns: pipelineExportColumns,
            }),
          );
      sendSheet(
        res,
        pipelineExportSheet(rows),
        name,
        q.format,
        `${label} leads`,
      );
    },
  );
  // Administrators' All leads (update 057): search, filters, counts and
  // pages are worked out in the database across every lead; numbers are
  // added as in every lead list. With selection, the IDs of up to 500
  // matching leads.
  // The call outcome and temperature filters are update 058's: the list of
  // 057 refuses them, after this server has already checked them.
  // Update 082: several agents go to the database as agents, one as agent.
  // Update 084: never_assigned, the leads none of these agents has had.
  // Update 086: first, only that many from the top of the list (selection).
  // Update 088: reassignable and outcomes, the Never assigned page's call
  // outcome rules. Update 090: agent_uncalled, Never Worked's Assigned but
  // Never Called.
  const adminLeads = async (req, ids) => {
    const { import_id, page, agent, first, ...q } = adminLeadsQuery.parse(
      req.query,
    );
    try {
      return await salesRpc(
        db,
        "admin_lead_list",
        {
          p_actor: req.user.id,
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
        },
        "057 after 056",
      );
    } catch (error) {
      const refused = countryRefusal(q, "Choose valid lead filters", error);
      if (refused !== error) throw refused;
      if (q.team && error.message === "Choose valid lead filters")
        throw Object.assign(
          new Error("The team filter needs CRM database update 098 after 097."),
          { status: 503 },
        );
      if (q.agent_uncalled && error.message === "Choose valid lead filters")
        throw Object.assign(
          new Error("Never Worked needs CRM database update 090 after 089."),
          { status: 503 },
        );
      if (
        (q.reassignable || q.outcomes) &&
        error.message === "Choose valid lead filters"
      )
        throw Object.assign(
          new Error("Never Worked needs CRM database update 088 after 087."),
          { status: 503 },
        );
      if (ids && first && error.message === "Choose valid lead filters")
        throw Object.assign(
          new Error(
            "Selecting this many leads needs CRM database update 087 after 086.",
          ),
          { status: 503 },
        );
      if (q.never_assigned && error.message === "Choose valid lead filters")
        throw Object.assign(
          new Error("Never Worked needs CRM database update 084 after 083."),
          { status: 503 },
        );
      // Update 087: before it, the database selects 500 leads at most
      // (2,000 on Never assigned, update 086).
      if (ids && / leads or fewer to select them all\.$/.test(error.message))
        throw Object.assign(
          new Error(
            "Selecting this many leads needs CRM database update 087 after 086.",
          ),
          { status: 503 },
        );
      if (
        (q.call === "never_called" || agent?.length > 1) &&
        error.message === "Choose valid lead filters"
      )
        throw Object.assign(
          new Error("This filter needs CRM database update 082 after 081."),
          { status: 503 },
        );
      if (q.usage && error.message === "Choose valid lead filters")
        throw Object.assign(
          new Error("Lead Usage needs CRM database update 075 after 074."),
          { status: 503 },
        );
      if (
        q.call === "not_connected" &&
        error.message === "Choose valid lead filters"
      )
        throw Object.assign(
          new Error("This filter needs CRM database update 063 after 062."),
          { status: 503 },
        );
      if (
        (q.outcome || q.temperature) &&
        error.message === "Choose valid lead filters"
      )
        throw Object.assign(
          new Error("This filter needs CRM database update 058 after 057."),
          { status: 503 },
        );
      throw error;
    }
  };
  router.get("/leads/all", adminOnly, async (req, res) => {
    const result = await adminLeads(req, false);
    res.set("Cache-Control", "no-store").json({
      ...result,
      data: await leadContacts(db, req, result.data),
    });
  });
  router.get("/leads/all/selection", adminOnly, reportLimit, async (req, res) =>
    res.json({ ids: (await adminLeads(req, true)).ids }),
  );
  // A lead's agent history (update 075): each assignment period with the
  // calls, notes, stage changes, follow-ups, visits and deals saved in it,
  // and who recorded each. Administrators only, in the server and the
  // database; no phone numbers.
  router.get("/leads/:id/agent-history", adminOnly, async (req, res) =>
    res
      .set("Cache-Control", "no-store")
      .json(
        await salesRpc(
          db,
          "admin_lead_agent_history",
          { p_actor: req.user.id, p_lead: uuid.parse(req.params.id) },
          "075 after 074",
        ),
      ),
  );
  // Assigns the selected leads that have no agent (update 057), never one
  // that has: the database skips and names those, and reports each lead.
  router.post(
    "/leads/assign-unassigned",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      const body = unassignedAssignment.parse(req.body);
      // Update 087: any number of leads, 500 to each call; round-robin in
      // whole rounds of the active agents it shares among.
      let size = partSize;
      if (body.mode === "round_robin" && body.lead_ids.length > partSize) {
        const agents = await db
          .from("profiles")
          .select("id")
          .eq("role", "agent")
          .eq("active", true);
        size = wholeRounds(agents.data?.length || 1);
      }
      res.json(
        await eachPart(
          (part) =>
            salesRpc(
              db,
              "assign_unassigned_leads",
              {
                p_lead_ids: part,
                p_actor: req.user.id,
                p_mode: body.mode,
                p_agent: body.agent_id || null,
                p_request: req.id,
              },
              "057 after 056",
            ),
          body.lead_ids,
          "Not assigned: the CRM could not finish. Select it and assign it again.",
          size,
        ),
      );
    },
  );
  // Moves the selected leads to one agent, whoever has them now (update
  // 060): the database reports each as assigned, reassigned, not changed
  // (already that agent's) or failed.
  router.post(
    "/leads/assign-selected",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      const body = selectedAssignment.parse(req.body);
      res.json(
        await salesRpc(
          db,
          "admin_assign_leads",
          {
            p_lead_ids: body.lead_ids,
            p_actor: req.user.id,
            p_agent: body.agent_id,
            p_request: req.id,
          },
          "060 after 059",
        ),
      );
    },
  );
  // Shares the selected leads among the chosen agents in turn, or gives them
  // to one agent, moving leads other agents have too (update 062). The
  // preview changes nothing; carrying it out works the plan out again under
  // the assignment lock, and returns the new plan instead (stale) if the
  // leads or agents changed since the preview. Update 082: from a Never
  // called list, leads their agent has called since stay with that agent.
  // Update 084: from the Never assigned page, no lead goes to an agent it
  // has had. Update 086: up to 2,000 from there, 500 to each call; update
  // 087: any number from any list. Update 090, Never Worked only: from
  // Assigned but Never Called, leads their agent has called since stay;
  // with quotas, only that many leads from each current agent move.
  for (const [path, apply, limit] of [
    ["/leads/distribute/preview", false, reportLimit],
    ["/leads/distribute", true, sensitiveLimit],
  ])
    router.post(path, adminOnly, limit, async (req, res) => {
      const body = leadDistribution.parse(req.body);
      const call = (ids, carry, token) =>
        salesRpc(
          db,
          body.uncalled
            ? "admin_distribute_agent_uncalled"
            : body.never_assigned
              ? "admin_distribute_never_assigned"
              : body.never_called
                ? "admin_distribute_never_called"
                : "admin_distribute_leads",
          {
            p_actor: req.user.id,
            p_lead_ids: ids,
            p_agents: body.agent_ids,
            p_apply: carry,
            p_token: token,
            p_request: req.id,
          },
          body.uncalled
            ? "090 after 089"
            : body.never_assigned
              ? "084 after 083"
              : body.never_called
                ? "082 after 081"
                : "062 after 061",
        );
      const job = {
        ids: body.lead_ids,
        agents: body.agent_ids,
        apply,
        token: body.token,
      };
      const result = body.quotas
        ? await distributeByQuotas(call, { ...job, quotas: body.quotas })
        : await distributeInParts(call, job);
      // Update 100: a plan not carried out says which chosen agents cannot
      // take their share now (receiving limits on), and why.
      if (!result.applied)
        result.receiving = await receivingCheck(
          db,
          req.user.id,
          result.results,
        );
      res.json(result);
    });
  // Update 091: automatic lead distribution (All leads → Unassigned → Auto
  // Assign Settings). Administrators only, here and in the database. The
  // worker's job autoAssignLeads assigns the batches; Run now assigns the
  // complete batches waiting at once, through the same database function.
  router.get("/leads/auto-assign", adminOnly, async (req, res) =>
    res
      .set("Cache-Control", "no-store")
      .json(
        await autoAssignRpc(db, "auto_assign_status", { p_actor: req.user.id }),
      ),
  );
  router.post(
    "/leads/auto-assign/preview",
    adminOnly,
    reportLimit,
    async (req, res) => {
      const body = autoAssignPreview.parse(req.body);
      res.json(
        await autoAssignRpc(db, "auto_assign_preview", {
          p_actor: req.user.id,
          p_batch: body.batch_size,
          p_rules: body.agents,
          p_scope: body.scope,
          // Update 100: only when given, so the call is 091's otherwise.
          ...(body.capacity && { p_capacity: body.capacity }),
        }),
      );
    },
  );
  router.put(
    "/leads/auto-assign",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      const body = autoAssignSave.parse(req.body);
      res.json(
        await autoAssignRpc(db, "auto_assign_save", {
          p_actor: req.user.id,
          p_version: body.version,
          p_state: body.state,
          p_batch: body.batch_size,
          p_scope: body.scope,
          p_rules: body.agents,
          p_request: req.id,
          ...(body.capacity && { p_capacity: body.capacity }),
        }),
      );
    },
  );
  router.post(
    "/leads/auto-assign/state",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      const body = autoAssignState.parse(req.body);
      res.json(
        await autoAssignRpc(db, "auto_assign_state", {
          p_actor: req.user.id,
          p_state: body.state,
          p_request: req.id,
        }),
      );
    },
  );
  router.post(
    "/leads/auto-assign/run",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      z.object({})
        .strict()
        .parse(req.body ?? {});
      res.json(await runAutoAssign(db, req.user.id, req.id));
    },
  );
  // Update 100: who can receive leads automatically now (Auto Assignment
  // and Auto Shuffle), why not, and administrators' time-limited
  // exceptions. Administrators only, here and in the database.
  const receiving = (name, args) => salesRpc(db, name, args, "100 after 099");
  router.get("/leads/receiving", adminOnly, reportLimit, async (req, res) =>
    res
      .set("Cache-Control", "no-store")
      .json(
        await receiving("receiver_eligibility_list", { p_actor: req.user.id }),
      ),
  );
  router.post(
    "/leads/receiving/exceptions",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      const body = receiverException.parse(req.body);
      res.json(
        await receiving("receiver_exception_save", {
          p_actor: req.user.id,
          p_agent: body.agent_id,
          p_kind: body.kind,
          p_purpose: body.purpose,
          p_days: body.days,
          p_reason: body.reason,
          p_request: req.id,
        }),
      );
    },
  );
  router.post(
    "/leads/receiving/exceptions/:id/end",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      const id = z.string().uuid().parse(req.params.id);
      z.object({})
        .strict()
        .parse(req.body ?? {});
      res.json(
        await receiving("receiver_exception_end", {
          p_actor: req.user.id,
          p_id: id,
          p_request: req.id,
        }),
      );
    },
  );
  router.get("/leads/selection", adminOnly, reportLimit, async (req, res) => {
    const q = listQuery.parse(req.query);
    let query = db
      .from("leads")
      .select("id", { count: "exact" })
      .is("deleted_at", null);
    if (q.search) {
      const number = q.search.replace(/^HD-/i, "");
      query =
        /^\d+$/.test(number) && BigInt(number) <= 9223372036854775807n
          ? query.or(`name.ilike.%${q.search}%,lead_no.eq.${BigInt(number)}`)
          : query.ilike("name", "%" + q.search + "%");
    }
    for (const [field, value] of [
      ["status", q.status],
      ["lost_reason", q.lost_reason],
      ["source", q.source],
      ["assigned_agent", q.agent],
      ["import_id", q.import_id],
    ])
      if (value) query = query.eq(field, value);
    const result = await query.order("id").limit(501);
    const rows = unwrap(result);
    if (result.count > 500 || rows.length > 500)
      throw Object.assign(
        new Error("Narrow your filter to 500 matching leads or fewer."),
        { status: 400 },
      );
    res.json({ ids: rows.map((row) => row.id) });
  });
  router.get("/leads/:id/phone", sensitiveLimit, async (req, res) => {
    phoneRevealQuery.parse(req.query);
    const [result] = await leadContacts(db, req, [
      { id: uuid.parse(req.params.id) },
    ]);
    // Update 095: a customer on Do Not Contact: no number, said plainly.
    if (result.contact_blocked)
      throw Object.assign(
        new Error(
          "This customer asked not to be contacted (Do Not Contact). Their number is not shown.",
        ),
        { status: 409 },
      );
    req.phoneRevealResponse = true;
    res.set("Cache-Control", "no-store").json({ phone: result.phone });
  });
  // Update 054: an agent corrects the name of a lead assigned to them now; an
  // administrator, of any lead. The database checks both and records the
  // name before and after in the audit.
  router.put("/leads/:id/name", sensitiveLimit, async (req, res) => {
    const id = uuid.parse(req.params.id);
    const body = leadName.safeParse(req.body);
    if (!body.success)
      return res.status(400).json({ error: body.error.issues[0].message });
    const { data, error } = await db.rpc("lead_rename", {
      p_lead: id,
      p_actor: req.user.id,
      p_name: body.data.name,
      p_request: req.id,
    });
    if (error) {
      const custom = /^HA(\d{3})$/.exec(error.code || "");
      const missing = ["PGRST202", "42883"].includes(error.code);
      throw Object.assign(
        new Error(
          custom
            ? error.message
            : missing
              ? "Editing names needs CRM database update 054."
              : "The name could not be saved. Please try again.",
        ),
        { status: custom ? Number(custom[1]) : 503 },
      );
    }
    res.json(data);
  });
  router.post("/leads/:id/assign", adminOnly, async (req, res) => {
    const body = z
      .object({ agent_id: uuid.nullable().optional() })
      .strict()
      .parse(req.body);
    const result = await assign(
      db,
      req,
      uuid.parse(req.params.id),
      body.agent_id,
    );
    // Update 095: a lead on Do Not Contact is not given to an agent. Update
    // 100: nor to an agent who cannot receive now.
    const blocked =
      contactBlockError(result.error) || receivingRefusal(result.error);
    if (blocked) throw blocked;
    res.json({ agent_id: unwrap(result) });
  });
  // What the customer submitted through an advertisement's Google Sheet
  // (update 056): administrators and the lead's agent, as the database
  // checks (404 otherwise).
  router.get("/leads/:id/inquiries", async (req, res) =>
    res.json(await leadInquiries(db, req.user, uuid.parse(req.params.id))),
  );
  router.get("/leads/:id/timeline", async (req, res) => {
    const lead = await ownedLead(db, req.user, req.params.id);
    // Update 061: on a lead reassigned to them, an agent sees the current
    // assignment only; administrators see everything.
    const since =
      (await agentWorkspaces(db, req.user, [lead.id]))?.get(lead.id)?.since ||
      null;
    const timeline = [];
    for (const table of [
      "notes",
      "calls",
      "followups",
      "visits",
      "deals",
      "assignments",
      "lead_status_history",
    ]) {
      let query = db
        .from(table)
        .select(since ? "*,workspace_state" : "*")
        .eq("lead_id", lead.id);
      if (since) query = query.in("workspace_state", shownStates);
      const data = unwrap(
        await query.order("created_at", { ascending: false }).limit(100),
      );
      // The first stage change of the assignment started from the earlier
      // assignment's stage, which is not shown.
      if (since && table === "lead_status_history" && data.length)
        data[data.length - 1] = { ...data.at(-1), from_status: null };
      timeline.push(
        ...(since ? workspaceRecords(data) : data).map((item) => ({
          ...item,
          kind: table,
        })),
      );
    }
    // Who did what comes from the audit log. If that lookup fails, the
    // activity itself is still shown, without the names.
    let items;
    try {
      items = await enrichTimeline(db, lead, timeline, since);
    } catch {
      console.error("Lead timeline shown without activity details");
      items = timeline.sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
    res.json(items);
  });
  // A call that ends with a promise to follow up schedules the follow-up. The
  // call is kept even if scheduling fails; the response then says so instead
  // of reporting success, so the call is not logged twice on a retry.
  const withFollowUp = async (req, leadId, dueAt, call, saved) => {
    if (!dueAt) return saved;
    try {
      return {
        ...saved,
        followup: await scheduleFollowUp(
          db,
          mutate,
          req,
          leadId,
          dueAt,
          callFollowUpNotes(call),
        ),
      };
    } catch (error) {
      return {
        ...saved,
        followup_error:
          error.message === "Forbidden"
            ? "You can no longer schedule follow-ups for this lead"
            : "The follow-up could not be saved.",
        // So the follow-up alone can be saved again, never the call.
        followup_due_at: new Date(dueAt).toISOString(),
        followup_notes: callFollowUpNotes(call),
      };
    }
  };
  const needsFollowUpTime = () =>
    Object.assign(
      new Error(
        "Choose when to follow up: a call marked Follow-up required schedules the follow-up",
      ),
      { status: 400 },
    );
  router.get("/followups/unscheduled", async (req, res) =>
    res.json(await unscheduledFollowUps(db, req.user)),
  );
  router.post("/leads/:id/calls/manual", sensitiveLimit, async (req, res) => {
    const lead = await ownedLead(db, req.user, req.params.id);
    const { follow_up_at: followUp, ...data } = manualCall(req.user.role).parse(
      req.body,
    );
    if (data.outcome === followUpOutcome && !followUp)
      throw needsFollowUpTime();
    const result = await db.rpc("log_manual_call", {
      p_lead: lead.id,
      p_actor: req.user.id,
      p_data: data,
      p_request: req.id,
    });
    if (["PGRST202", "42883"].includes(result.error?.code))
      throw Object.assign(
        new Error(
          "Manual call logging needs database migration 018. Ask your administrator to apply the CRM update.",
        ),
        { status: 503 },
      );
    // Update 095: no call is logged with a customer on Do Not Contact.
    const blocked = contactBlockError(result.error);
    if (blocked) throw blocked;
    res
      .status(201)
      .json(await withFollowUp(req, lead.id, followUp, data, unwrap(result)));
  });
  router.post("/leads/:id/call", sensitiveLimit, async (req, res) => {
    if (!callCapabilities().mock)
      throw Object.assign(
        new Error(
          "Calling is unavailable. Use Log a call to record a phone conversation.",
        ),
        { status: 404 },
      );
    const lead = await ownedLead(db, req.user, req.params.id);
    const provider = callingProvider();
    // Update 095: the number is read first, so no call (not even a failed
    // one) is recorded for a customer on Do Not Contact; the database gives
    // no number for them.
    const phone = unwrap(await db.rpc("private_phone", { p_lead: lead.id }));
    if (!phone)
      throw Object.assign(
        new Error(
          "This lead has no number that can be called. A customer who asked not to be contacted is never called.",
        ),
        { status: 409 },
      );
    // Persist intent before external side effects. Provider must support idempotency by this call ID.
    const row = await mutate(req, "calls", null, {
      lead_id: lead.id,
      status: "initiated",
    });
    try {
      const call = await provider.initiate({
        destination: phone,
        agent: req.user.id,
        idempotencyKey: row.id,
      });
      res.status(201).json({
        ...(await mutate(req, "calls", row.id, {
          provider_call_id: call.id,
          status: call.status,
        })),
        provider: provider.name,
      });
    } catch (e) {
      await mutate(req, "calls", row.id, { status: "failed" });
      throw e;
    }
  });
  router.post("/calls/:id/mock-complete", async (req, res) => {
    if (
      process.env.NODE_ENV === "production" ||
      process.env.CALL_PROVIDER !== "mock"
    )
      throw Object.assign(new Error("Mock disabled"), { status: 404 });
    const call = unwrap(
      await db
        .from("calls")
        .select("*")
        .eq("id", uuid.parse(req.params.id))
        .single(),
    );
    await ownedLead(db, req.user, call.lead_id);
    if (!call.provider_call_id?.startsWith("mock-"))
      throw Object.assign(new Error("Not a mock call"), { status: 400 });
    res.json(
      await mutate(req, "calls", call.id, {
        status: "completed",
        ended_at: new Date().toISOString(),
        duration_seconds: Math.max(
          0,
          Math.floor((Date.now() - Date.parse(call.started_at)) / 1000),
        ),
      }),
    );
  });
  router.get(
    "/calls/:id/recording",
    adminOnly,
    sensitiveLimit,
    async (req, res) => {
      uuid.parse(req.params.id);
      const result = unwrap(
        await db.rpc("recording_access", { p_call: req.params.id }),
      );
      if (!result?.storage_path)
        throw Object.assign(new Error("Recording unavailable or expired"), {
          status: 404,
        });
      await audit(db, req, "playback", "calls", req.params.id);
      res
        .set("Cache-Control", "no-store")
        .json(
          unwrap(
            await db.storage
              .from("recordings")
              .createSignedUrl(result.storage_path, 60),
          ),
        );
    },
  );
  const reportQuery = z
    .object({
      from: z.iso.datetime({ offset: true }),
      to: z.iso.datetime({ offset: true }),
      agent: uuid.optional(),
      source: z.enum(["manual", "CSV", "Meta", "WhatsApp", "other"]).optional(),
    })
    .strict()
    .refine((v) => v.from < v.to, { message: "Date range must be increasing" });
  router.get("/dashboard", reportLimit, async (req, res) => {
    const range = z
      .object({
        from: z.iso.datetime({ offset: true }),
        to: z.iso.datetime({ offset: true }),
      })
      .strict()
      .refine((value) => Date.parse(value.from) < Date.parse(value.to))
      .parse(req.query);
    res.json(await dashboardSnapshot(db, req.user, range));
  });
  router.get("/reports", reportLimit, async (req, res) => {
    const q = reportQuery.parse(req.query);
    res.json(
      unwrap(
        await db.rpc("crm_metrics", {
          p_actor: req.user.id,
          p_from: q.from,
          p_to: q.to,
          p_agent: q.agent || null,
          p_source: q.source || null,
        }),
      ),
    );
  });
  router.get("/reports/export", adminOnly, exportLimit, async (req, res) => {
    const q = reportQuery.parse(req.query);
    const data = unwrap(
      await db.rpc("crm_metrics", {
        p_actor: req.user.id,
        p_from: q.from,
        p_to: q.to,
        p_agent: q.agent || null,
        p_source: q.source || null,
      }),
    );
    res
      .type("text/csv")
      .attachment("hd-marketing-report.csv")
      .send(
        "metric,value\r\n" +
          Object.entries(data)
            .filter(([, v]) => typeof v === "number")
            .map(([k, v]) => [csvCell(k), csvCell(v)].join(","))
            .join("\r\n"),
      );
  });
  router.get("/leaderboard", reportLimit, async (req, res) => {
    const q = reportQuery.parse(req.query);
    res.json(
      unwrap(
        await db.rpc("crm_leaderboard", {
          p_actor: req.user.id,
          p_from: q.from,
          p_to: q.to,
        }),
      ),
    );
  });
  // Audit history (update 043): one query per page resolves every person and
  // record; entries are described in plain English and their metadata is
  // sanitized before it leaves the server. Audit entries are only read.
  const auditRpc = async (name, args) => {
    const result = await db.rpc(name, args);
    if (["PGRST202", "42883"].includes(result.error?.code))
      throw Object.assign(
        new Error("Audit history needs CRM database update 043."),
        { status: 503 },
      );
    return unwrap(result);
  };
  router.get("/audit", adminOnly, async (req, res) => {
    const q = auditQuery.parse(req.query);
    if (
      (q.module && !auditModules.some(([key]) => key === q.module)) ||
      (q.kind && !auditKinds.some(([key]) => key === q.kind))
    )
      throw Object.assign(new Error("Unknown activity filter"), {
        status: 400,
      });
    // A module and action type that never occur together match nothing.
    const match = auditMatches(q);
    const page =
      match && !match.length
        ? { page: q.page, limit: q.limit, count: 0, data: [] }
        : await auditRpc("audit_page", {
            p_actor: req.user.id,
            p_filters: {
              sort: q.sort,
              ...(q.search ? { search: q.search } : {}),
              ...(q.from ? { from: q.from } : {}),
              ...(q.to ? { to: q.to } : {}),
              ...(q.actor ? { actor: q.actor } : {}),
              ...(match ? { match } : {}),
            },
            p_page: q.page,
            p_limit: q.limit,
          });
    res.json({
      ...page,
      data: page.data.map(presentAuditEntry),
      modules: auditModules.map(([key, label]) => ({ key, label })),
      kinds: auditKinds.map(([key, label]) => ({ key, label })),
    });
  });
  router.get("/audit/actors", adminOnly, async (req, res) => {
    const people = await auditRpc("audit_actors", { p_actor: req.user.id });
    res.json(
      people.map((p) => ({
        id: p.id,
        name: p.name + (p.deleted ? " (deleted account)" : ""),
        detail: [
          p.role === "admin" ? "Admin" : "Agent",
          p.uid ? `UID ${p.uid}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    );
  });
  for (const table of [
    "leads",
    "calls",
    "targets",
    "followups",
    "visits",
    "deals",
  ]) {
    router.get("/" + table, async (req, res) => {
      const q = listQuery.parse(req.query);
      let query = db
        .from(table)
        .select(
          ["calls", "followups", "visits", "deals"].includes(table)
            ? "*,leads!inner(lead_no,name,assigned_agent)"
            : "*",
          { count: "exact" },
        );
      // Update 061: an agent's records leave out earlier assignments' work
      // on leads reassigned to them.
      const scoped =
        !["leads", "targets"].includes(table) &&
        (await workspaceReady(db, req.user));
      if (req.user.role !== "admin") {
        if (table === "leads") query = query.eq("assigned_agent", req.user.id);
        else if (table === "targets") query = query.eq("agent_id", req.user.id);
        else {
          query = db
            .from(table)
            .select(
              "*," +
                (scoped ? "workspace_state," : "") +
                "leads!inner(lead_no,name,assigned_agent)",
              { count: "exact" },
            )
            .eq("leads.assigned_agent", req.user.id);
          if (scoped) query = query.in("workspace_state", shownStates);
        }
      }
      if (table === "leads") query = query.is("deleted_at", null);
      if (["calls", "followups", "visits", "deals"].includes(table))
        query = query.is("leads.deleted_at", null);
      if (q.search) {
        if (table !== "leads")
          throw Object.assign(new Error("Search not supported"), {
            status: 400,
          });
        const number = q.search.replace(/^HD-/i, "");
        query =
          table === "leads" &&
          /^\d+$/.test(number) &&
          BigInt(number) <= 9223372036854775807n
            ? query.or(`name.ilike.%${q.search}%,lead_no.eq.${BigInt(number)}`)
            : query.ilike("name", "%" + q.search + "%");
      }
      // Update 067: a lead's own status and lost reason are, on a lead
      // reassigned to the agent, the earlier agent's result, so an agent
      // could tell them from which leads such a filter returns. Agents
      // filter by their own stage in My leads.
      if (
        table === "leads" &&
        (q.status || q.lost_reason) &&
        (await workspaceReady(db, req.user))
      )
        throw Object.assign(
          new Error("Filter your leads by stage in My leads."),
          { status: 400 },
        );
      if (q.status) {
        if (!["leads", "calls", "followups", "visits"].includes(table))
          throw Object.assign(new Error("Status not supported"), {
            status: 400,
          });
        query = query.eq("status", q.status);
      }
      if (q.method) {
        if (table !== "calls")
          throw Object.assign(
            new Error("Method filter is only available for calls"),
            { status: 400 },
          );
        query = query.eq("method", q.method);
      }
      if (q.import_id) {
        if (table !== "leads")
          throw Object.assign(
            new Error("File filter is only available for leads"),
            { status: 400 },
          );
        const file = await fileRpc(db, "lead_import_summary", {
          p_import: q.import_id,
          p_actor: req.user.id,
        });
        if (!file)
          throw Object.assign(new Error("File not found"), { status: 404 });
        query = query.eq("import_id", q.import_id);
      }
      if (q.source && table === "leads") query = query.eq("source", q.source);
      if (q.lost_reason) {
        if (table !== "leads")
          throw Object.assign(
            new Error("Lost reason filter is only available for leads"),
            { status: 400 },
          );
        query = query.eq("lost_reason", q.lost_reason);
      }
      // A follow-up belongs to the lead's current owner, as agents see it.
      if (q.agent && req.user.role === "admin")
        query = query.eq(
          table === "leads"
            ? "assigned_agent"
            : table === "followups"
              ? "leads.assigned_agent"
              : "agent_id",
          q.agent,
        );
      if (q.call) {
        if (table !== "leads")
          throw Object.assign(
            new Error("First-call filter is only available for leads"),
            { status: 400 },
          );
        // Open leads still waiting for the owner's first call (update 038).
        query = query
          .is("first_call_at", null)
          .not("call_due_at", "is", null)
          .not("assigned_agent", "is", null)
          .not("status", "in", "(won,lost)");
        const now = new Date().toISOString();
        query =
          q.call === "missed"
            ? query.lt("call_due_at", now)
            : query.gte("call_due_at", now);
      }
      if (q.view && table === "followups") {
        const now = new Date().toISOString();
        if (q.view === "completed" || q.view === "cancelled")
          query = query.eq("status", q.view);
        else {
          query = query.eq("status", "pending");
          if (q.view === "overdue") query = query.lt("due_at", now);
          else if (q.view === "upcoming") query = query.gt("due_at", now);
          else if (q.view === "due")
            query = query.lte(
              "due_at",
              new Date(Date.now() + 86400000).toISOString(),
            );
        }
      }
      const sort =
        q.sort === "name"
          ? table === "leads"
            ? "name"
            : "created_at"
          : q.sort === "updated_at" && ["calls", "targets"].includes(table)
            ? "created_at"
            : (q.sort === "call_due_at" && table !== "leads") ||
                (q.sort === "due_at" && table !== "followups")
              ? "created_at"
              : q.sort;
      const result = await query
        .order(sort, { ascending: q.direction === "asc" })
        .order("id", { ascending: q.direction === "asc" })
        .range((q.page - 1) * q.limit, q.page * q.limit - 1);
      res.json({
        data:
          table === "leads"
            ? await workspaceLeads(
                db,
                req.user,
                await leadContacts(db, req, unwrap(result)),
              )
            : scoped
              ? workspaceRecords(unwrap(result))
              : unwrap(result),
        count: result.count,
        page: q.page,
        limit: q.limit,
      });
    });
    if (table === "leads")
      router.get("/leads/:id", async (req, res) => {
        const lead = await ownedLead(db, req.user, req.params.id);
        const [contact] = await workspaceLeads(
          db,
          req.user,
          await leadContacts(db, req, [lead]),
        );
        res.json(contact);
      });
    if (!["leads", "calls"].includes(table))
      router.post("/" + table, async (req, res) => {
        if (table === "targets" && req.user.role !== "admin")
          return res
            .status(403)
            .json({ error: "Administrator access required" });
        const data = (table === "deals" ? dealCreate : schemas[table]).parse(
          req.body,
        );
        if (table === "deals" && data.stage === "won" && !data.close_date)
          throw Object.assign(new Error("Won deals require close date"), {
            status: 400,
          });
        res.status(201).json(await mutate(req, table, null, data));
      });
    router.patch("/" + table + "/:id", sensitiveLimit, async (req, res) => {
      const id = uuid.parse(req.params.id);
      if (table === "targets" && req.user.role !== "admin")
        return res.status(403).json({ error: "Administrator access required" });
      // Update 095: the follow-up form says why a follow-up's time changed
      // (the customer asked, or an internal reason); the database records
      // it with the change. Without it the change is recorded as before,
      // with no reason given.
      let change = null;
      if (
        table === "followups" &&
        req.body &&
        typeof req.body === "object" &&
        ("change_reason" in req.body || "change_note" in req.body)
      ) {
        const { change_reason, change_note, ...rest } = req.body;
        change = followUpChangeReason.parse(
          change_note === undefined
            ? { change_reason }
            : { change_reason, change_note },
        );
        req.body = rest;
      }
      const parsed = (
        table === "leads"
          ? req.user.role === "agent"
            ? agentLeadUpdate
            : leadUpdate
          : table === "deals"
            ? dealUpdate
            : schemas[table].partial()
      ).parse(req.body);
      // Zod defaults can appear inside partial schemas. PATCH must change only
      // submitted fields, including when a visit/deal triggers a pipeline move.
      let data = Object.fromEntries(
        Object.entries(parsed).filter(([field]) =>
          Object.hasOwn(req.body, field),
        ),
      );
      // Update 061: an earlier assignment's work stays as it was recorded
      // (the database refuses it too; this says why). Looked up first, on the
      // agent's own leads only, so a refused change reveals nothing about
      // such a record (update 067).
      let earlier = null;
      if (
        ["calls", "followups", "visits", "deals"].includes(table) &&
        (await workspaceReady(db, req.user))
      ) {
        const row = unwrap(
          await db
            .from(table)
            .select("workspace_state,lead_id")
            .eq("id", id)
            .maybeSingle(),
        );
        const owner =
          row &&
          unwrap(
            await db
              .from("leads")
              .select("assigned_agent")
              .eq("id", row.lead_id)
              .maybeSingle(),
          )?.assigned_agent;
        // Anyone else's record is refused below as not found.
        if (owner === req.user.id) earlier = row.workspace_state;
      }
      if (earlier === "hidden")
        throw Object.assign(new Error(earlierWorkRefusal(table, earlier, [])), {
          status: 403,
        });
      let followUp;
      if (table === "calls") {
        ({ follow_up_at: followUp, ...data } = callOutcome.parse(req.body));
        data.outcome_submitted_at = new Date().toISOString();
        data.missing_outcome = false;
        // Choosing Follow-up required for a call schedules the follow-up.
        if (data.outcome === followUpOutcome && !followUp) {
          const before = unwrap(
            await db
              .from("calls")
              .select("lead_id,outcome")
              .eq("id", id)
              .maybeSingle(),
          );
          if (before) await ownedLead(db, req.user, before.lead_id);
          if (before && before.outcome !== followUpOutcome)
            throw needsFollowUpTime();
        }
      }
      // A carried-over commitment: only its time, status and property.
      if (earlier) {
        const refusal = earlierWorkRefusal(
          table,
          earlier,
          Object.keys(data).filter(
            (field) =>
              ![
                "outcome_submitted_at",
                "missing_outcome",
                "lead_id",
                "agent_id",
              ].includes(field),
          ),
        );
        if (refusal) throw Object.assign(new Error(refusal), { status: 403 });
      }
      if (
        table === "leads" &&
        req.user.role === "admin" &&
        (Object.hasOwn(data, "phone") || Object.hasOwn(data, "assigned_agent"))
      )
        return res.json(
          await leadManagementRpc(db, "edit_lead", {
            p_lead: id,
            p_data: data,
            p_actor: req.user.id,
            p_request: req.id,
          }),
        );
      const saved = change
        ? await followUpChange(req, id, data, change)
        : await mutate(req, table, id, data);
      res.json(
        table === "calls" && followUp
          ? await withFollowUp(req, saved.lead_id, followUp, saved, saved)
          : saved,
      );
    });
  }
  router.post("/notes", async (req, res) =>
    res
      .status(201)
      .json(await mutate(req, "notes", null, schemas.notes.parse(req.body))),
  );
  return router;
}
