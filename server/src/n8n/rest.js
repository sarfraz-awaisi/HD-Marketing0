// The n8n connector's HTTPS API (update 113): read-only GET endpoints under
// /api/n8n/v1 for n8n's HTTP Request node. It sits behind the same access
// key check, n8n on/off switch, rate limits and activity log as the MCP
// address (see index.js), and each endpoint belongs to one of the areas an
// administrator switches on. Payroll is never offered here.
//
// Two kinds of endpoint:
// - summaries: the connector's reports (server/src/mcp/tools.js, used as
//   they are), with the report's own options as query parameters;
// - record lists: one page of records (public.n8n_records), at most 31 days
//   and 200 records a page, with lead numbers but never customer names,
//   phone numbers or notes.
import { z } from "zod";
import { TOOLS, ToolError, loggedArgs } from "../mcp/tools.js";
import { withoutIds } from "../mcp/shape.js";
import {
  PERIODS,
  PeriodError,
  PK_TIMEZONE,
  pkTime,
  periodShown,
  resolvePeriod,
} from "../mcp/periods.js";
import { AREAS, areaOf } from "./areas.js";

export const API_PREFIX = "/api/n8n/v1";
// The MCP cap (100,000 characters) is sized for an AI's context; an HTTP
// Request node reads more, and pages bound the record lists. This only
// protects memory: a full page of 200 attendance days is about 100 KB.
export const API_MAX_CHARS = 1_000_000;

// Summary endpoints: path → report.
export const SUMMARIES = {
  summary: "get_business_overview",
  deals: "get_deals_summary",
  pipeline: "get_lead_pipeline_summary",
  "site-visits/summary": "get_site_visits_summary",
  agents: "get_agents_summary",
  "agents/compare": "compare_agents",
  "calls/summary": "get_calls_summary",
  teams: "get_team_performance",
  "followups/summary": "get_followups_summary",
  "leads/never-worked": "get_never_worked_leads",
  kpis: "get_kpi_status",
  "attendance/summary": "get_attendance_summary",
  "attendance/times": "get_attendance_times",
  "automation/auto-assign": "get_auto_assignment_status",
  "automation/auto-shuffle": "get_auto_shuffle_status",
};
// GET /agents/{uid}: one agent's performance.
const AGENT_TOOL = "get_agent_performance";

const ATTENDANCE_STATES = [
  "checked_in",
  "checked_out",
  "incomplete",
  "absent",
  "leave",
  "holiday",
  "day_off",
  "not_checked_in",
  "upcoming",
  "not_tracked",
  "not_employed",
];

const time = "ISO 8601 in Pakistan time (+05:00).";
const PERSON =
  "{ name, uid (CRM UID), role, active }: the employee, never an internal id.";

// Record lists: path → how to read and describe them.
export const LISTS = {
  calls: {
    list: "calls",
    area: "agents",
    title: "Call records",
    statuses: ["all", "answered", "not_answered"],
    defaultStatus: "all",
    who: "agent",
    definitions: {
      id: "The call's record id (stable; use it to skip duplicates).",
      lead_no: "The CRM lead number (customer details are never shared).",
      agent: `The agent credited with the call, as Reports counts it. ${PERSON}`,
      started_at: `When the call started. ${time}`,
      ended_at: `When the call ended. ${time}`,
      duration_seconds:
        "Talk time in seconds as recorded (0 or empty when not answered).",
      status:
        "completed = answered; failed = not answered; initiated or ringing = a calling-system call not finished.",
      answered: "true when the call was answered (status completed).",
      outcome:
        "The outcome the agent chose: No answer, Busy, Wrong number, Number off, Interested, Not interested, Follow-up required, Site visit scheduled, Deal discussion or Closed lost.",
      method:
        "manual = recorded by the agent in the CRM; provider or mock = placed through a calling system.",
      outcome_missing: "true when the agent has not chosen an outcome yet.",
    },
  },
  "first-calls": {
    list: "first_calls",
    area: "agents",
    title: "First calls",
    statuses: ["all", "on_time", "deadline_missed"],
    defaultStatus: "all",
    who: "agent",
    definitions: {
      id: "The assignment's record id (stable).",
      lead_no: "The CRM lead number.",
      agent: `The agent the lead was assigned to. ${PERSON}`,
      assigned_at: `When the lead was assigned to the agent. ${time}`,
      call_due_at: `The first-call deadline (empty when there is none). ${time}`,
      first_call_at: `The agent's first call on the lead after it was assigned (empty if none yet). ${time}`,
      minutes_to_first_call:
        "Minutes from assignment to the first call (empty if not called yet).",
      on_time:
        "true: first call by the deadline; false: the deadline passed first; empty: no deadline, or it has not passed yet.",
      status_filter:
        "all = first calls made in the period; on_time = those by their deadline; deadline_missed = deadlines in the period that passed without a first call in time.",
    },
  },
  followups: {
    list: "followups",
    area: "leads",
    title: "Follow-ups",
    statuses: ["due", "overdue", "created", "completed"],
    defaultStatus: "due",
    who: "agent",
    definitions: {
      id: "The follow-up's record id (stable).",
      lead_no: "The CRM lead number.",
      agent:
        "due and overdue: the lead's current agent; created: the agent who added it; completed: the agent it belongs to. " +
        PERSON,
      due_at: `When the follow-up is due. ${time}`,
      status: "pending, completed or cancelled.",
      overdue_minutes:
        "Minutes past due at generated_at, for open follow-ups past due; empty otherwise.",
      created_at: `When it was added. ${time}`,
      completed_at: `When it was completed (empty if not). ${time}`,
      status_filter:
        "due = open follow-ups due in the period, earliest first; overdue = LIVE: open and past due at generated_at, most overdue first (the period is not used); created = added in the period; completed = completed in the period.",
    },
  },
  "site-visits": {
    list: "site_visits",
    area: "business",
    title: "Site visits",
    statuses: ["scheduled", "completed", "cancelled", "no-show"],
    defaultStatus: null,
    who: "agent",
    definitions: {
      id: "The visit's record id (stable).",
      lead_no: "The CRM lead number.",
      agent: `The agent handling the visit. ${PERSON}`,
      scheduled_at: `When the visit is or was scheduled. ${time}`,
      status: "scheduled, completed, cancelled or no-show (its status now).",
      property: "{ title, location, city } of the property, if one is linked.",
      created_at: `When the visit was booked. ${time}`,
      updated_at: `When the visit was last changed. ${time}`,
    },
  },
  attendance: {
    list: "attendance",
    area: "attendance",
    title: "Attendance records",
    statuses: ATTENDANCE_STATES,
    defaultStatus: null,
    who: "employee",
    roles: true,
    definitions: {
      employee: PERSON,
      date: "The day (YYYY-MM-DD, Pakistan time).",
      state:
        "checked_in (in, not out yet), checked_out, incomplete (checked in but never out), absent, leave, holiday, day_off, not_checked_in (today, not yet), upcoming (a future day), not_tracked or not_employed.",
      punctuality:
        "on_time, within_grace or late (empty without a check-in).",
      check_in_at: `Check-in time (empty if none). ${time}`,
      check_out_at: `Check-out time (empty if none). ${time}`,
      late_minutes: "Minutes after the shift start at check-in.",
      worked_minutes: "Minutes worked (after check-out).",
      early_departure_minutes: "Minutes left before the shift end.",
      overtime_minutes: "Minutes worked after the shift end.",
      shift_start: "The day's shift start (HH:MM, Pakistan time).",
      shift_end: "The day's shift end (HH:MM, Pakistan time).",
      holiday: "The holiday's name on a holiday.",
      leave_type: "The type of approved leave on a leave day.",
      corrected: "true when an administrator corrected the day.",
      correction_pending: "true when a correction request is waiting.",
    },
  },
};

const LIVE_STATUS = { followups: "overdue" };

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// The inner type of a report option (optional, default and nullable
// unwrapped), to read query strings as the report expects them.
function baseType(schema) {
  let s = schema;
  for (let i = 0; i < 6 && s; i += 1) {
    const def = s._zod?.def;
    if (!def) return null;
    if (["optional", "default", "nullable", "prefault"].includes(def.type)) {
      s = def.innerType;
      continue;
    }
    return def;
  }
  return null;
}
function fromQuery(schema, raw) {
  if (Array.isArray(raw)) return raw;
  const def = baseType(schema);
  if (def?.type === "boolean")
    return raw === "true" ? true : raw === "false" ? false : raw;
  if (def?.type === "number")
    return /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  if (def?.type === "array")
    return String(raw)
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => fromQuery(def.element, x));
  return raw;
}
const issues = (error) =>
  error.issues
    .slice(0, 4)
    .map((i) => (i.path.length ? i.path.join(".") + ": " : "") + i.message)
    .join("; ")
    .slice(0, 300);

const listQuery = (spec) =>
  z
    .object({
      period: z.enum(PERIODS).optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional(),
      [spec.who]: z
        .string()
        .regex(/^\d{1,9}$/, `Give the ${spec.who}'s CRM UID (a number)`)
        .optional(),
      status: z.enum(spec.statuses).optional(),
      ...(spec.roles ? { role: z.enum(["agent", "staff", "admin"]).optional() } : {}),
      page: z.coerce.number().int().min(1).max(100000).optional(),
      page_size: z.coerce.number().int().min(1).max(200).optional(),
    })
    .strict();

// What the request asks for: { kind, path, area, tool?, spec? }.
export function route(path) {
  if (Object.hasOwn(SUMMARIES, path)) {
    const tool = TOOLS.find((t) => t.name === SUMMARIES[path]);
    return { kind: "summary", path, tool, area: areaOf(tool.name) };
  }
  const agent = path.match(/^agents\/(\d{1,9})$/);
  if (agent) {
    const tool = TOOLS.find((t) => t.name === AGENT_TOOL);
    return {
      kind: "summary",
      path: "agents/{uid}",
      tool,
      area: areaOf(AGENT_TOOL),
      fixed: { agent: agent[1] },
    };
  }
  if (Object.hasOwn(LISTS, path))
    return { kind: "list", path, spec: LISTS[path], area: LISTS[path].area };
  return null;
}

async function runSummary(db, user, r, query) {
  const shape = r.tool.input.shape ?? {};
  const args = {};
  for (const [k, v] of Object.entries(query)) {
    if (r.fixed && k in r.fixed)
      throw new ApiError(400, `Give ${k} in the address, not as a parameter.`);
    if (!Object.hasOwn(shape, k))
      throw new ApiError(400, `Unknown parameter: ${k.slice(0, 40)}.`);
    args[k] = fromQuery(shape[k], v);
  }
  Object.assign(args, r.fixed ?? {});
  const parsed = r.tool.input.safeParse(args);
  if (!parsed.success) throw new ApiError(400, issues(parsed.error));
  const out = withoutIds(
    await r.tool.run({ db, user, cache: {} }, parsed.data),
  );
  return { body: out, records: out.records_returned ?? null, args: parsed.data };
}

async function runList(db, user, r, query, config) {
  const parsed = listQuery(r.spec).safeParse(query);
  if (!parsed.success) throw new ApiError(400, issues(parsed.error));
  const q = parsed.data;
  const status = q.status ?? r.spec.defaultStatus;
  const live = LIVE_STATUS[r.path] === status;
  let p;
  try {
    p = resolvePeriod(q, { maxDays: 31, fallback: "today" });
  } catch (e) {
    if (e instanceof PeriodError) throw new ApiError(400, e.message);
    throw e;
  }
  const page = q.page ?? 1;
  const size = q.page_size ?? 100;
  const who = q[r.spec.who];
  const { data, error } = await db.rpc("n8n_records", {
    p_actor: user.id,
    p_query: {
      list: r.spec.list,
      from: p.from_ts,
      to: p.to_ts,
      page,
      page_size: size,
      ...(status ? { status } : {}),
      ...(who ? { agent_uid: Number(who) } : {}),
      ...(q.role ? { role: q.role } : {}),
    },
  });
  if (error) {
    if (error.code === "P0002") throw new ApiError(404, error.message);
    if (error.code === "22023") throw new ApiError(400, error.message);
    throw Object.assign(new Error("n8n_records failed"), { code: error.code });
  }
  const total = Number(data?.total ?? 0);
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  const pages = Math.max(1, Math.ceil(total / size));
  const hasMore = page * size < total;
  const next = new URLSearchParams({ ...query, page: String(page + 1) });
  return {
    body: {
      report: r.spec.title,
      ...(live
        ? {
            period: null,
            live: true,
            data_freshness:
              "Live: the state at generated_at (Pakistan time). The period is not used.",
          }
        : {
            period: periodShown(p),
            live: false,
            data_freshness:
              "Read from the CRM database at generated_at (Pakistan time). Records in the period; status fields are as they are now.",
          }),
      generated_at: pkTime(new Date().toISOString()),
      timezone: PK_TIMEZONE,
      filters: {
        [r.spec.who]: who ? Number(who) : null,
        status: status ?? null,
        ...(r.spec.roles ? { role: q.role ?? null } : {}),
      },
      pagination: {
        page,
        page_size: size,
        total,
        total_pages: pages,
        has_more: hasMore,
        next_page: hasMore ? page + 1 : null,
        next_url: hasMore
          ? `${config.publicUrl}${API_PREFIX}/${r.path}?${next}`
          : null,
      },
      definitions: r.spec.definitions,
      data: rows,
    },
    records: rows.length,
    args: { ...q, status },
  };
}

// The handler behind the key check (req.n8n set by index.js).
export function n8nApi(db, { config, logActivity }) {
  const send = (res, req, status, body) =>
    res
      .status(status)
      .set("Cache-Control", "no-store")
      .json(status >= 400 ? { error: body, request_id: req.id } : body);

  return async (req, res, next) => {
    const n8n = req.n8n.extra;
    if (req.method !== "GET")
      return res
        .set("Allow", "GET")
        .status(405)
        .json({ error: "The n8n API is read only: use GET.", request_id: req.id });
    const path = req.path.replace(/^\/+|\/+$/g, "");
    const r = route(path);
    if (!r)
      return send(
        res,
        req,
        404,
        `No such n8n API endpoint: /${path.slice(0, 60)}. See docs/N8N_API.md.`,
      );
    const tool = `GET /v1/${r.path}`;
    const query = { ...req.query };
    const started = performance.now();
    const entry = {
      event: "tool_call",
      key_id: n8n.keyId,
      key_label: n8n.keyLabel,
      user_id: n8n.user.id,
      area: r.area,
      tool,
      args: loggedArgs({ ...query, ...(r.fixed ?? {}) }),
      ip: n8n.ip,
      request_id: n8n.requestId,
    };
    let status = 200,
      body,
      outcome = "ok",
      detail = null,
      records = null;
    try {
      if (!n8n.areas.includes(r.area)) {
        const label = AREAS.find((a) => a.key === r.area)?.label ?? r.area;
        status = 403;
        outcome = "refused";
        detail = "Area switched off";
        body = `${label} is switched off for n8n. An administrator can switch it on in the CRM (Claude connector → n8n).`;
      } else {
        const out =
          r.kind === "summary"
            ? await runSummary(db, n8n.user, r, query)
            : await runList(db, n8n.user, r, query, config);
        if (JSON.stringify(out.body).length > API_MAX_CHARS)
          throw new ApiError(
            400,
            "This report is too large. Choose a shorter period, one agent, or a smaller page.",
          );
        body = out.body;
        records = out.records;
        entry.args = loggedArgs(out.args);
      }
    } catch (error) {
      if (error instanceof ApiError || error instanceof ToolError) {
        status = error instanceof ApiError ? error.status : 400;
        outcome = "refused";
        detail = error.message.slice(0, 200);
        body = error.message;
      } else {
        status = 503;
        outcome = "error";
        detail = "Report failed" + (error?.code ? ` (${error.code})` : "");
        console.error(
          JSON.stringify({
            event: "n8n_api_error",
            endpoint: tool,
            request_id: n8n.requestId,
            code: error?.code ?? null,
            message: String(error?.message ?? error).slice(0, 200),
          }),
        );
        body = `The CRM could not produce this report right now. Try again in a minute (reference ${n8n.requestId}).`;
      }
    }
    try {
      await logActivity(db, {
        ...entry,
        outcome,
        detail,
        records,
        duration_ms: Math.round(performance.now() - started),
      });
    } catch {
      // Nothing leaves the CRM unless it was recorded.
      return send(
        res,
        req,
        503,
        `The CRM could not record this request, so it was not answered (reference ${n8n.requestId}).`,
      );
    }
    try {
      send(res, req, status, body);
    } catch (error) {
      next(error);
    }
  };
}
