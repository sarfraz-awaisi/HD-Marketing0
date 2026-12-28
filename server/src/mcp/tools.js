// The Claude connector's report tools (update 106). Read-only: each tool
// calls only the CRM's own reporting functions, with the connected person
// as the actor, so the database checks their access again on every call.
// No tool writes, runs SQL of its own, or returns customer contact details,
// notes or internal IDs (see shape.js). Inputs are strict: an unknown or
// malformed argument is refused before anything is read.
import { z } from "zod";
import { kpiReport } from "../services/kpis.js";
import {
  addDays,
  periodFields,
  periodShown,
  pkTime,
  pkToday,
  resolvePeriod,
  PeriodError,
} from "./periods.js";
import { leadNo, money, num, pct, report, text, when } from "./shape.js";
import {
  agentReportMetrics,
  define,
  extra,
  funnelWords,
  summaryMetrics,
} from "./definitions.js";

// A refusal or problem Claude can explain to the person.
export class ToolError extends Error {}

async function rpc(ctx, name, args) {
  const { data, error } = await ctx.db.rpc(name, {
    p_actor: ctx.user.id,
    ...args,
  });
  if (!error) return data;
  if (error.code === "42501")
    throw new ToolError("The CRM refused this report for your account.");
  if (["PGRST202", "42883"].includes(error.code))
    throw new ToolError("This report needs a newer CRM database update.");
  if (
    (["22023", "P0001", "P0002"].includes(error.code) ||
      /^HA4\d\d$/.test(error.code ?? "")) &&
    error.message
  )
    throw new ToolError(text(error.message, 200));
  throw Object.assign(new Error(`${name} failed`), { code: error.code });
}
const period = (args, options) => {
  try {
    return resolvePeriod(args, options);
  } catch (e) {
    if (e instanceof PeriodError) throw new ToolError(e.message);
    throw e;
  }
};

// ------------------------------------------------------------- agents
const agentRef = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[\p{L}\p{N} .'-]+$/u, "Use the agent's name or CRM UID")
  .describe("The agent's name (or part of it) or their CRM UID number.");

// Agents as the CRM lists them (team_overview: every agent, active or not).
async function agentList(ctx) {
  ctx.cache.agents ??= rpc(ctx, "team_overview", {});
  return ctx.cache.agents;
}
const squash = (s) =>
  String(s ?? "")
    .toLocaleLowerCase()
    .replace(/\s+/g, " ")
    .trim();
async function findAgent(ctx, ref) {
  const { agents = [], teams = [] } = await agentList(ctx);
  const wanted = squash(ref);
  const shown = (a) =>
    `${text(a.name, 60)} (UID ${a.uid}${a.active ? "" : ", disabled"})`;
  let match = /^\d{1,9}$/.test(wanted)
    ? agents.filter((a) => String(a.uid) === wanted)
    : [];
  if (!match.length) match = agents.filter((a) => squash(a.name) === wanted);
  if (!match.length)
    match = agents.filter((a) => squash(a.name).includes(wanted));
  if (match.length === 1) return { ...match[0], teams };
  if (match.length > 1)
    throw new ToolError(
      `Several agents match "${text(ref, 40)}": ${match.slice(0, 10).map(shown).join(", ")}. Ask which one is meant, then use the name in full or the UID.`,
    );
  throw new ToolError(
    `No agent matches "${text(ref, 40)}". Agents: ${
      agents
        .filter((a) => a.active)
        .slice(0, 40)
        .map(shown)
        .join(", ") || "none"
    }.`,
  );
}

// ---------------------------------------------------------- attendance
const employeeRef = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[\p{L}\p{N} .'-]+$/u, "Use the employee's name or CRM UID")
  .describe(
    "The employee's name (or part of it) or their CRM UID number: an agent, staff member or administrator.",
  );
// Everyone whose attendance the CRM tracks or has records for, active or
// not (attendance_employees, as Attendance management lists them).
async function findEmployee(ctx, ref) {
  ctx.cache.employees ??= rpc(ctx, "attendance_employees", {});
  const people = (await ctx.cache.employees) ?? [];
  const wanted = squash(ref);
  const shown = (e) =>
    `${text(e.name, 60)} (${[e.uid ? `UID ${e.uid}` : null, e.role, e.active ? null : "disabled"].filter(Boolean).join(", ")})`;
  let match = /^\d{1,9}$/.test(wanted)
    ? people.filter((e) => String(e.uid) === wanted)
    : [];
  if (!match.length) match = people.filter((e) => squash(e.name) === wanted);
  if (!match.length)
    match = people.filter((e) => squash(e.name).includes(wanted));
  if (match.length === 1) return match[0];
  if (match.length > 1)
    throw new ToolError(
      `Several employees match "${text(ref, 40)}": ${match.slice(0, 10).map(shown).join(", ")}. Ask which one is meant, then use the name in full or the UID.`,
    );
  throw new ToolError(
    `No employee with attendance matches "${text(ref, 40)}". Employees: ${
      people
        .filter((e) => e.active)
        .slice(0, 40)
        .map(shown)
        .join(", ") || "none"
    }.`,
  );
}
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const weekday = (day) => WEEKDAYS[new Date(day + "T00:00:00Z").getUTCDay()];
const hours = (minutes) =>
  num(minutes) === null ? null : Math.round((num(minutes) / 60) * 10) / 10;
// A check-in or check-out as a Pakistan clock time ("09:05"); with its
// date when it falls on another day (a checkout after midnight).
function clock(value, day) {
  const shown = pkTime(value);
  if (!shown) return null;
  return shown.slice(0, 10) === day ? shown.slice(11, 16) : shown.slice(0, 16);
}
const shiftText = (start, end) =>
  start && end
    ? `${String(start).slice(0, 5)}-${String(end).slice(0, 5)}`
    : null;
// Only the fields with something to say, so long registers stay small.
const filled = (row) =>
  Object.fromEntries(
    Object.entries(row).filter(
      ([, v]) => v !== null && v !== undefined && v !== false,
    ),
  );
// One attendance day (attendance_days) as the report shows it.
function attendanceDay(d) {
  return filled({
    state: d.state,
    check_in: clock(d.check_in_at, d.day),
    check_out: d.check_out_at
      ? clock(d.check_out_at, d.day)
      : d.check_in_at
        ? "not checked out"
        : null,
    punctuality: d.punctuality,
    late_minutes: num(d.late_minutes) || null,
    worked_hours: d.check_out_at ? hours(d.worked_minutes) : null,
    early_departure_minutes: num(d.early_departure_minutes) || null,
    overtime_hours: num(d.overtime_minutes) ? hours(d.overtime_minutes) : null,
    shift: shiftText(d.shift_start, d.shift_end),
    holiday: text(d.holiday, 60),
    leave: text(d.leave_type, 30),
    corrected: Boolean(d.corrected),
    pending_correction: Boolean(d.pending_correction),
  });
}
// Earliest, latest and average of the clock times on their own day.
function clockStats(times) {
  const minutes = times
    .filter((t) => /^\d\d:\d\d$/.test(t ?? ""))
    .map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  if (!minutes.length) return null;
  const hm = (m) =>
    `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return {
    average: hm(
      Math.round(minutes.reduce((a, b) => a + b, 0) / minutes.length),
    ),
    earliest: hm(Math.min(...minutes)),
    latest: hm(Math.max(...minutes)),
    days: minutes.length,
  };
}
// An employee's period totals (attendance_totals / attendance_period).
const attendanceTotals = (e = {}) => ({
  scheduled_days: e.scheduled_days,
  present_days: e.present_days,
  on_time_days: e.on_time_days,
  late_days: e.late_days,
  leave_days: e.leave_days,
  absent_days: e.absent_days,
  incomplete_days: e.incomplete_days,
  holiday_days: e.holiday_days,
  attendance_percent: e.attendance_percent,
  worked_hours: hours(e.worked_minutes ?? 0),
  overtime_hours: hours(e.overtime_minutes ?? 0),
  early_departure_days: e.early_departure_days,
});
const ATTENDANCE_TIME_DEFINITIONS = {
  check_in:
    "When the employee checked in, Pakistan time (HH:MM; with the date when it was on another day).",
  check_out:
    'When the employee checked out, Pakistan time; "not checked out" when the day has a check-in only.',
  state:
    "checked_in (at work now), checked_out, incomplete (checked in, never checked out), absent, not_checked_in (today, shift not over yet), leave, holiday, day_off, not_employed (outside the employee's attendance dates).",
  punctuality:
    "on_time, within_grace (late but within the grace minutes), late: the check-in against the shift start.",
  late_minutes: "Minutes after the shift start at check-in.",
  worked_hours: "Check-in to check-out of the day.",
  early_departure_minutes: "Minutes before the shift end at check-out.",
  shift: "The employee's shift that day, Pakistan time.",
  corrected: "The times were changed by an approved correction.",
  pending_correction: "The employee asked for a correction that is waiting.",
};

// One agent's numbers from Team performance (report_team) and the Reports
// page's Agents table (report_agents), under the CRM's metric names.
const TEAM_KEYS = [
  "received",
  "received_first_time",
  "received_reassigned",
  "moved_away",
  "calls",
  "answered",
  "not_answered",
  "leads_called",
  "leads_answered",
  "interested",
  "not_interested",
  "followup_required",
  "admin_calls",
  "first_calls",
  "on_time",
  "deadlines_missed",
  "followups_created",
  "followups_completed",
  "notes",
  "worked_minutes",
];
const NOW_KEYS = [
  "waiting_now",
  "missed_now",
  "not_connected_now",
  "followups_overdue_now",
  "followup_leads",
];
function agentNumbers(t = {}, a = {}) {
  const row = {};
  for (const k of TEAM_KEYS) row[k] = num(t[k]) ?? 0;
  row.answer_rate_percent = pct(t.answered, t.calls);
  row.on_time_percent = pct(a.on_time_first_calls, a.first_calls_with_deadline);
  row.talk_minutes = num(a.talk_minutes) ?? num(t.talk_minutes) ?? 0;
  row.won_deals = num(a.won_deals) ?? 0;
  row.revenue_pkr = money(a.revenue) ?? 0;
  row.visits_completed = num(a.visits_completed) ?? 0;
  row.now = Object.fromEntries(NOW_KEYS.map((k) => [k, num(t[k]) ?? 0]));
  return row;
}
async function teamNumbers(ctx, p) {
  const [team, agents] = await Promise.all([
    rpc(ctx, "report_team", { p_from: p.from_ts, p_to: p.to_ts }),
    rpc(ctx, "report_agents", { p_from: p.from_ts, p_to: p.to_ts }),
  ]);
  const extraBy = new Map((agents ?? []).map((a) => [a.agent_id, a]));
  const rows = (team?.agents ?? []).map((t) => ({
    id: t.agent_id,
    agent: text(t.name),
    uid: t.uid,
    active: Boolean(t.active),
    attendance_tracked: Boolean(t.attendance_tracked),
    ...agentNumbers(t, extraBy.get(t.agent_id)),
  }));
  const sum = (k) => rows.reduce((s, r) => s + (r[k] ?? 0), 0);
  const total = {
    ...agentNumbers(team?.total ?? {}, {
      won_deals: sum("won_deals"),
      revenue: sum("revenue_pkr"),
      visits_completed: sum("visits_completed"),
      talk_minutes: sum("talk_minutes"),
      on_time_first_calls: (agents ?? []).reduce(
        (s, a) => s + (num(a.on_time_first_calls) ?? 0),
        0,
      ),
      first_calls_with_deadline: (agents ?? []).reduce(
        (s, a) => s + (num(a.first_calls_with_deadline) ?? 0),
        0,
      ),
    }),
  };
  return { rows, total };
}
const withoutId = ({ id, ...row }) => row;
const TEAM_DEFINITIONS = () => ({
  ...define(...TEAM_KEYS, ...NOW_KEYS),
  answer_rate_percent: extra.answer_rate_percent,
  on_time_percent: extra.on_time_percent,
  ...agentReportMetrics,
  now: extra.historical_vs_now,
  first_calls_vs_answered: extra.first_calls_vs_answered,
});

// ------------------------------------------------------------- the tools
const range = (fallback) => periodFields(fallback);
const limitField = (d = 10) =>
  z
    .number()
    .int()
    .min(1)
    .max(25)
    .optional()
    .describe(`How many records to list (1-25, default ${d}).`);
const SORTS = [
  "calls",
  "answered",
  "received",
  "first_calls",
  "deadlines_missed",
  "interested",
  "won_deals",
  "revenue_pkr",
  "agent",
];

export const TOOLS = [
  {
    name: "get_business_overview",
    title: "Business overview",
    description:
      "Company-wide CRM summary for a period: leads created, calls, first calls and their speed, follow-ups, site visits, won deals and revenue, leads by source and open leads by stage. Use first for broad questions such as 'how is business this week'.",
    input: z.object({ ...range("this_month") }).strict(),
    async run(ctx, args) {
      const p = period(args);
      const m = await rpc(ctx, "crm_metrics", {
        p_from: p.from_ts,
        p_to: p.to_ts,
        p_agent: null,
        p_source: null,
      });
      const keys = Object.keys(summaryMetrics).filter(
        (k) => !["open_by_status", "by_source"].includes(k),
      );
      const data = {
        in_period: Object.fromEntries(
          [
            "leads",
            "completed_calls",
            "leads_contacted",
            "first_calls",
            "on_time_first_calls",
            "first_calls_with_deadline",
            "avg_first_call_minutes",
            "missed_in_period",
            "followups_completed",
            "completed_visits",
            "won_deals",
            "revenue",
          ].map((k) => [
            k === "revenue" ? "revenue_pkr" : k,
            k === "revenue" ? money(m[k]) : num(m[k]),
          ]),
        ),
        now: Object.fromEntries(
          [
            "total_leads",
            "uncalled_leads",
            "missed_first_calls",
            "due_followups",
            "overdue_followups",
            "scheduled_visits",
            "today_completed_calls",
            "active_agents",
          ].map((k) => [k, num(m[k])]),
        ),
        on_time_percent: pct(
          m.on_time_first_calls,
          m.first_calls_with_deadline,
        ),
        leads_created_by_source: m.by_source ?? {},
        open_leads_by_stage_now: m.open_by_status ?? {},
      };
      return report({
        title: "Business overview",
        period: periodShown(p),
        data,
        definitions: {
          ...Object.fromEntries(
            keys.map((k) => [
              k === "revenue" ? "revenue_pkr" : k,
              summaryMetrics[k],
            ]),
          ),
          leads_created_by_source: summaryMetrics.by_source,
          open_leads_by_stage_now: summaryMetrics.open_by_status,
          now: extra.historical_vs_now,
        },
      });
    },
  },
  {
    name: "get_agents_summary",
    title: "Agents summary",
    description:
      "Every agent's numbers for a period, as Team performance shows them: leads received, calls, answered calls, first calls and deadlines, call outcomes, follow-ups, talk and worked time, won deals, revenue and site visits, plus their current waiting/missed/overdue counts. Includes an all-agents total.",
    input: z
      .object({
        ...range("this_month"),
        include_inactive: z
          .boolean()
          .optional()
          .describe("Include disabled agents (default false)."),
        sort_by: z
          .enum(SORTS)
          .optional()
          .describe("Order of the agents (default calls, highest first)."),
      })
      .strict(),
    async run(ctx, args) {
      const p = period(args);
      const { rows, total } = await teamNumbers(ctx, p);
      const key = args.sort_by || "calls";
      const list = rows
        .filter((r) => args.include_inactive || r.active)
        .sort((x, y) =>
          key === "agent"
            ? String(x.agent).localeCompare(String(y.agent))
            : (y[key] ?? 0) - (x[key] ?? 0),
        )
        .map(withoutId);
      return report({
        title: "Agents summary",
        period: periodShown(p),
        data: { agents: list, all_agents_total: total },
        definitions: TEAM_DEFINITIONS(),
        records: list.length,
      });
    },
  },
  {
    name: "get_agent_performance",
    title: "One agent's performance",
    description:
      "One agent's numbers for a period (as Team performance counts them), with a day-by-day breakdown and their current lead pipeline (Hot/Warm/Cold, follow-ups due and overdue). Name the agent by name or CRM UID.",
    input: z
      .object({
        agent: agentRef,
        ...range("this_month"),
        daily: z
          .boolean()
          .optional()
          .describe(
            "Include the day-by-day breakdown (default true; periods up to 92 days).",
          ),
      })
      .strict(),
    async run(ctx, args) {
      const p = period(args);
      const agent = await findAgent(ctx, args.agent);
      const wantDays = args.daily !== false;
      if (wantDays && p.days > 92)
        throw new ToolError(
          "Choose at most 92 days for a day-by-day breakdown, or set daily to false.",
        );
      const [{ rows }, days, pipeline] = await Promise.all([
        teamNumbers(ctx, p),
        wantDays
          ? rpc(ctx, "report_team_days", {
              p_from: p.from_ts,
              p_to: p.to_ts,
              p_agent: agent.id,
            })
          : null,
        rpc(ctx, "admin_agent_pipeline", {
          p_agent: agent.id,
          p_query: { page: 1 },
        }),
      ]);
      const row = rows.find((r) => r.id === agent.id);
      const team = (agent.teams ?? []).find((t) => t.id === agent.team_id);
      return report({
        title: `Agent performance: ${text(agent.name, 60)}`,
        period: periodShown(p),
        data: {
          agent: text(agent.name, 60),
          uid: agent.uid,
          active: Boolean(agent.active),
          team: team ? text(team.name, 60) : null,
          numbers: row ? withoutId(row) : null,
          ...(days
            ? { by_day: (days.days ?? []).map((d) => ({ ...d, day: d.day })) }
            : {}),
          pipeline_now: {
            open_leads_by_temperature: pipeline?.temperatures ?? null,
            followups_due: num(pipeline?.summary?.followups_due),
            followups_overdue: num(pipeline?.summary?.followups_overdue),
            earlier_leads_contacted: num(pipeline?.summary?.earlier),
          },
        },
        definitions: {
          ...TEAM_DEFINITIONS(),
          temperature: extra.temperature,
          by_day:
            "The agent's numbers for each Pakistan day of the period (same definitions).",
        },
        notes: row
          ? []
          : [
              "This agent has no Team performance row for the period (for example, not an agent then).",
            ],
        records: days?.days?.length,
      });
    },
  },
  {
    name: "compare_agents",
    title: "Compare agents",
    description:
      "Side-by-side numbers for 2 to 8 agents over a period, and (by default) the change from the previous period of the same length, to spot productivity changes.",
    input: z
      .object({
        agents: z
          .array(agentRef)
          .min(2)
          .max(8)
          .describe("2 to 8 agents, by name or CRM UID."),
        ...range("this_month"),
        compare_previous: z
          .boolean()
          .optional()
          .describe(
            "Also show the previous period of equal length and the change (default true).",
          ),
      })
      .strict(),
    async run(ctx, args) {
      const p = period(args);
      const found = [];
      for (const ref of args.agents) {
        const a = await findAgent(ctx, ref);
        if (!found.some((f) => f.id === a.id)) found.push(a);
      }
      if (found.length < 2)
        throw new ToolError("Name at least two different agents.");
      const prev =
        args.compare_previous === false
          ? null
          : {
              ...period({ from: p.previous.from, to: p.previous.to }),
              label: `The ${p.days} days just before`,
            };
      const [now, before] = await Promise.all([
        teamNumbers(ctx, p),
        prev ? teamNumbers(ctx, prev) : null,
      ]);
      const KEYS = [
        "received",
        "calls",
        "answered",
        "answer_rate_percent",
        "leads_called",
        "first_calls",
        "on_time_percent",
        "deadlines_missed",
        "interested",
        "followups_completed",
        "talk_minutes",
        "worked_minutes",
        "won_deals",
        "revenue_pkr",
        "visits_completed",
      ];
      const agents = found.map((a) => {
        const cur = now.rows.find((r) => r.id === a.id);
        const old = before?.rows.find((r) => r.id === a.id);
        const pick = (r) =>
          r ? Object.fromEntries(KEYS.map((k) => [k, r[k]])) : null;
        return {
          agent: text(a.name, 60),
          uid: a.uid,
          active: Boolean(a.active),
          this_period: pick(cur),
          ...(prev
            ? {
                previous_period: pick(old),
                change:
                  cur && old
                    ? Object.fromEntries(
                        KEYS.map((k) => [
                          k,
                          cur[k] === null || old[k] === null
                            ? null
                            : Math.round((cur[k] - old[k]) * 10) / 10,
                        ]),
                      )
                    : null,
              }
            : {}),
          now: cur?.now ?? null,
        };
      });
      return report({
        title: "Agent comparison",
        period: {
          ...periodShown(p),
          ...(prev ? { previous_period: periodShown(prev) } : {}),
        },
        data: { agents },
        definitions: {
          ...TEAM_DEFINITIONS(),
          change:
            "This period minus the previous period (percentage points for percentages).",
        },
        notes:
          prev?.still_running || p.still_running
            ? [
                "A period that includes today is still running, so a fair comparison may need equal finished periods.",
              ]
            : [],
        records: agents.length,
      });
    },
  },
  {
    name: "get_calls_summary",
    title: "Calls summary",
    description:
      "Calling activity for a period: recorded calls, answered and not answered, answer rate, different leads called and spoken to, first calls on time and missed deadlines, call outcomes, administrators' calls and talk time; per agent, or one agent with a daily trend. Distinguishes first calls from answered calls.",
    input: z
      .object({ ...range("this_week"), agent: agentRef.optional() })
      .strict(),
    async run(ctx, args) {
      const p = period(args, { fallback: "this_week" });
      const agent = args.agent ? await findAgent(ctx, args.agent) : null;
      if (agent && p.days > 92)
        throw new ToolError(
          "Choose at most 92 days for one agent's daily call trend.",
        );
      const [{ rows, total }, days] = await Promise.all([
        teamNumbers(ctx, p),
        agent
          ? rpc(ctx, "report_team_days", {
              p_from: p.from_ts,
              p_to: p.to_ts,
              p_agent: agent.id,
            })
          : null,
      ]);
      const CALL = [
        "calls",
        "answered",
        "not_answered",
        "answer_rate_percent",
        "leads_called",
        "leads_answered",
        "first_calls",
        "on_time",
        "on_time_percent",
        "deadlines_missed",
        "interested",
        "not_interested",
        "followup_required",
        "admin_calls",
        "talk_minutes",
      ];
      const pick = (r) => Object.fromEntries(CALL.map((k) => [k, r[k]]));
      const per = (
        agent
          ? rows.filter((r) => r.id === agent.id)
          : rows.filter((r) => r.active || r.calls > 0)
      )
        .sort((x, y) => y.calls - x.calls)
        .map((r) => ({
          agent: r.agent,
          uid: r.uid,
          ...pick(r),
          missed_first_call_now: r.now.missed_now,
        }));
      return report({
        title: agent ? `Calls: ${text(agent.name, 60)}` : "Calls summary",
        period: periodShown(p),
        data: {
          ...(agent ? {} : { all_agents: pick(total) }),
          agents: per,
          ...(days
            ? {
                by_day: (days.days ?? []).map((d) => ({
                  day: d.day,
                  calls: d.calls,
                  answered: d.answered,
                  leads_called: d.leads_called,
                  first_calls: d.first_calls,
                  deadlines_missed: d.deadlines_missed,
                })),
              }
            : {}),
        },
        definitions: {
          ...define(...CALL, "missed_now"),
          answer_rate_percent: extra.answer_rate_percent,
          on_time_percent: extra.on_time_percent,
          talk_minutes: agentReportMetrics.talk_minutes,
          first_calls_vs_answered: extra.first_calls_vs_answered,
        },
        records: per.length,
      });
    },
  },
  {
    name: "get_kpi_status",
    title: "Daily KPI status",
    description:
      "Daily KPI results for a period (up to 31 days) as the CRM's Daily KPIs report judges them: for each agent and KPI, days met, below target, missed or pending, weekly KPI results, missing entries, and today's calls. Optionally one agent.",
    input: z
      .object({ ...range("this_week"), agent: agentRef.optional() })
      .strict(),
    async run(ctx, args) {
      const p = period(args, { maxDays: 31, fallback: "this_week" });
      const agent = args.agent ? await findAgent(ctx, args.agent) : null;
      const facts = await rpc(ctx, "kpi_facts", {
        p_from: p.from,
        p_to: p.to,
        p_agent: agent?.id ?? null,
      });
      const today = facts.today ?? pkToday();
      const todays =
        p.to < today
          ? await rpc(ctx, "kpi_facts", {
              p_from: today,
              p_to: today,
              p_agent: agent?.id ?? null,
            })
          : null;
      const r = kpiReport(facts, p.from, p.to, todays?.measures ?? null);
      const kpis = (r.kpis ?? facts.kpis ?? []).map((k) => ({
        kpi: text(k.name ?? k.title, 60),
        frequency: k.frequency ?? null,
        target: k.target ?? null,
        measured_by_crm: Boolean(k.measure),
        ...(k.id ? { _id: k.id } : {}),
      }));
      const nameOf = new Map(kpis.map((k) => [k._id, k.kpi]));
      const daily = (c) => ({
        days: c.daily.days,
        met: c.daily.met,
        below: c.daily.below,
        missed: c.daily.missed,
        pending: c.daily.pending,
        under_review: c.daily.review ?? 0,
        not_due: c.daily.not_due ?? 0,
        target: c.daily.target,
      });
      const weekly = (c, weeks) => ({
        met: c.weekly.met,
        missed: c.weekly.missed,
        in_progress: c.weekly.in_progress,
        ...(weeks
          ? {
              weeks: (c.weekly.weeks ?? []).map((w) => ({
                start: w.start,
                end: w.end,
                total: w.total,
                target: w.target,
                status: w.status,
              })),
            }
          : {}),
      });
      // One agent: every KPI in full. Everyone: active agents only, one
      // short row per KPI (in the order of data.kpis), so a large team
      // stays within Claude's result size.
      const rows = (r.agents ?? []).filter((a) => agent || a.active !== false);
      const agents = rows.map((a) => {
        const head = {
          agent: text(a.name, 60),
          uid: a.uid,
          ...(agent ? { active: a.active } : {}),
          today_calls: a.today_calls ?? null,
          overall: a.overall ?? null,
          entries: a.entries ?? null,
        };
        if (agent)
          return {
            ...head,
            kpis: Object.entries(a.cells ?? {}).map(([id, c]) => ({
              kpi: nameOf.get(id) ?? "KPI",
              ...(c.daily ? { daily: daily(c) } : {}),
              ...(c.weekly ? { weekly: weekly(c, true) } : {}),
              ...(c.entries ? { entries: c.entries } : {}),
            })),
          };
        return {
          ...head,
          results: kpis.map((k) => {
            const c = a.cells?.[k._id];
            if (!c) return null;
            if (c.daily)
              return [
                c.daily.met,
                c.daily.below,
                c.daily.missed,
                c.daily.pending,
                c.daily.review ?? 0,
                c.daily.days,
              ];
            if (c.weekly)
              return [c.weekly.met, c.weekly.missed, c.weekly.in_progress];
            return null;
          }),
        };
      });
      return report({
        title: agent
          ? `Daily KPIs: ${text(agent.name, 60)}`
          : "Daily KPI status",
        period: periodShown(p),
        data: { kpis: kpis.map(({ _id, ...k }) => k), agents },
        definitions: {
          daily:
            "Days the KPI applied: met (target reached), below (answered under target), missed (no answer for a past working day), pending (today, still open), under_review (evidence awaiting review), not_due (nothing to measure that day).",
          weekly:
            "Weekly KPIs: each week's total against its target; in_progress = the current week.",
          entries:
            "Answers the agent had to enter: expected, answered, missing (past days) and pending (still open).",
          overall: "All the agent's KPIs together: met, due, pending, missing.",
          results:
            "Everyone view: one entry per KPI, in the order of data.kpis. Daily KPI: [met, below, missed, pending, under_review, days]. Weekly KPI: [weeks met, weeks missed, weeks in progress]. null: the KPI does not apply to this agent. Ask for one agent for day and week details.",
          today_calls:
            "Today calls: every call the agent saved an outcome for today (Pakistan time), on any lead. A count to read, not a KPI.",
        },
        notes: kpis.length
          ? agent
            ? []
            : [
                "Active agents only. Name one agent for the full day and week details.",
              ]
          : ["No Daily KPIs are set up in the CRM for this period."],
        records: agents.length,
      });
    },
  },
  {
    name: "get_never_worked_leads",
    title: "Never worked leads",
    description:
      "Leads nobody has worked: 'Assigned but Never Called' (no call outcome saved by their current agent since receiving them), per agent, plus the unassigned company pool; optionally leads a chosen agent has never had. Can list a few by CRM lead number (never customer contact details).",
    input: z
      .object({
        agent: agentRef
          .optional()
          .describe("Only this agent's never-called leads (current agent)."),
        never_had_by: agentRef
          .optional()
          .describe(
            "Also count leads this agent has never had (Never Assigned to Selected Agent).",
          ),
        list: z
          .boolean()
          .optional()
          .describe("List some of the never-called leads (default false)."),
        limit: limitField(10),
      })
      .strict(),
    async run(ctx, args) {
      const agent = args.agent ? await findAgent(ctx, args.agent) : null;
      const neverHad = args.never_had_by
        ? await findAgent(ctx, args.never_had_by)
        : null;
      const base = { agent_uncalled: true, reassignable: true, page: 1 };
      const [all, pool, neverHadList] = await Promise.all([
        rpc(ctx, "admin_lead_list", {
          p_query: { ...base, ...(agent ? { agent: agent.id } : {}) },
        }),
        rpc(ctx, "admin_lead_list", {
          p_query: { assignment: "unassigned", page: 1 },
        }),
        neverHad
          ? rpc(ctx, "admin_lead_list", {
              p_query: {
                never_assigned: [neverHad.id],
                reassignable: true,
                page: 1,
              },
            })
          : null,
      ]);
      let perAgent = null;
      if (!agent) {
        const { agents = [] } = await agentList(ctx);
        const active = agents.filter((a) => a.active).slice(0, 60);
        perAgent = [];
        for (let i = 0; i < active.length; i += 6) {
          const part = await Promise.all(
            active.slice(i, i + 6).map(async (a) => ({
              agent: text(a.name, 60),
              uid: a.uid,
              never_called:
                num(
                  (
                    await rpc(ctx, "admin_lead_list", {
                      p_query: { ...base, agent: a.id },
                    })
                  )?.count,
                ) ?? 0,
            })),
          );
          perAgent.push(...part);
        }
        perAgent = perAgent
          .filter((a) => a.never_called > 0)
          .sort((x, y) => y.never_called - x.never_called);
      }
      const limit = args.limit ?? 10;
      const listed = args.list
        ? (all?.data ?? []).slice(0, limit).map((l) => ({
            lead_no: leadNo(l.lead_no),
            source: text(l.source, 30),
            ad_name: text(l.ad_name, 60),
            status: l.status,
            agent: text(l.assigned_name, 60),
            received_at: when(l.assigned_at),
            first_call_due: when(l.call_due_at),
            days_waiting: l.assigned_at
              ? Math.floor((Date.now() - Date.parse(l.assigned_at)) / 86400000)
              : null,
            last_call_outcome: l.last_call_outcome ?? null,
            agents_had: num(l.agents_used),
          }))
        : undefined;
      return report({
        title: "Never worked leads",
        data: {
          assigned_but_never_called: num(all?.count) ?? 0,
          ...(agent ? { agent: text(agent.name, 60) } : { by_agent: perAgent }),
          unassigned_company_pool: num(pool?.count) ?? 0,
          ...(neverHad
            ? {
                never_had_by: {
                  agent: text(neverHad.name, 60),
                  leads: num(neverHadList?.count) ?? 0,
                },
              }
            : {}),
          ...(listed ? { leads: listed } : {}),
        },
        definitions: {
          assigned_but_never_called:
            "Leads (not deleted) whose current agent has saved no call outcome on them since receiving them, not marked Won or Lost, leaving out leads an agent is working on by their latest outcome (as the Never Worked page counts them). Counted now.",
          unassigned_company_pool: "Leads with no agent now (not deleted).",
          never_had_by:
            "Leads the chosen agent has never had, leaving out leads an agent is working on (Never Assigned to Selected Agent).",
          lead_no:
            "The CRM lead number: search it in All leads to open the lead.",
        },
        notes: [
          "Counted now, whatever period is asked about.",
          ...(perAgent && perAgent.length >= 60
            ? ["Only the first 60 active agents are broken down."]
            : []),
          "Customer names and contact details are never shared with Claude; use the lead numbers in the CRM.",
        ],
        records: listed?.length ?? 0,
      });
    },
  },
  {
    name: "get_lead_pipeline_summary",
    title: "Lead pipeline summary",
    description:
      "Open leads now by stage, Hot/Warm/Cold rating and follow-ups per agent (Lead pipeline), plus the funnel for leads created in a period (how many reached each stage). Optionally one agent.",
    input: z
      .object({ ...range("this_month"), agent: agentRef.optional() })
      .strict(),
    async run(ctx, args) {
      const p = period(args);
      const agent = args.agent ? await findAgent(ctx, args.agent) : null;
      const [metrics, funnel] = await Promise.all([
        rpc(ctx, "crm_metrics", {
          p_from: p.from_ts,
          p_to: p.to_ts,
          p_agent: agent?.id ?? null,
          p_source: null,
        }),
        rpc(ctx, "report_funnel", {
          p_from: p.from_ts,
          p_to: p.to_ts,
          p_agent: agent?.id ?? null,
          p_source: null,
        }),
      ]);
      let agents = [];
      if (agent) {
        const one = await rpc(ctx, "admin_agent_pipeline", {
          p_agent: agent.id,
          p_query: { page: 1 },
        });
        agents = [
          {
            agent: text(agent.name, 60),
            uid: agent.uid,
            ...pipelineCounts(one?.summary ?? {}),
          },
        ];
      } else {
        for (let page = 1; page <= 10; page++) {
          const res = await rpc(ctx, "admin_pipeline_agents", {
            p_query: { page },
          });
          agents.push(
            ...(res?.data ?? []).map((a) => ({
              agent: text(a.name, 60),
              uid: a.uid,
              active: a.active,
              ...pipelineCounts(a),
            })),
          );
          if (
            !res?.data?.length ||
            page * (res.limit ?? 20) >= (res.count ?? 0)
          )
            break;
        }
      }
      return report({
        title: agent
          ? `Lead pipeline: ${text(agent.name, 60)}`
          : "Lead pipeline summary",
        period: periodShown(p),
        data: {
          open_leads_by_stage_now: metrics?.open_by_status ?? {},
          funnel_for_leads_created_in_period: {
            total: funnel?.total ?? 0,
            lost: funnel?.lost ?? 0,
            stages: funnel?.stages ?? [],
          },
          agents,
        },
        definitions: {
          open_leads_by_stage_now: summaryMetrics.open_by_status,
          funnel_total: funnelWords.total,
          funnel_stages: funnelWords.stages,
          funnel_lost: funnelWords.lost,
          hot_warm_cold_none:
            extra.temperature + " Counts the agent's current open leads.",
          contacted: "The agent's current leads with a saved call outcome.",
          followups_due: "The agent's pending follow-ups due (now).",
          followups_overdue:
            "The agent's pending follow-ups past their time (now).",
          earlier: "Leads the agent called before, now with another agent.",
        },
        records: agents.length,
      });
    },
  },
  {
    name: "get_followups_summary",
    title: "Follow-ups summary",
    description:
      "Follow-ups: due and overdue now (company and per agent), follow-ups created and completed in a period, and calls ending Follow-up required. Optionally lists the most overdue by CRM lead number.",
    input: z
      .object({
        ...range("this_week"),
        agent: agentRef.optional(),
        list_overdue: z
          .boolean()
          .optional()
          .describe("List overdue follow-ups (default false)."),
        limit: limitField(10),
      })
      .strict(),
    async run(ctx, args) {
      const p = period(args, { fallback: "this_week" });
      const agent = args.agent ? await findAgent(ctx, args.agent) : null;
      const [metrics, { rows }] = await Promise.all([
        rpc(ctx, "crm_metrics", {
          p_from: p.from_ts,
          p_to: p.to_ts,
          p_agent: agent?.id ?? null,
          p_source: null,
        }),
        teamNumbers(ctx, p),
      ]);
      const per = rows
        .filter((r) =>
          agent
            ? r.id === agent.id
            : r.active || r.followups_created || r.now.followups_overdue_now,
        )
        .map((r) => ({
          agent: r.agent,
          uid: r.uid,
          overdue_now: r.now.followups_overdue_now,
          followup_leads_now: r.now.followup_leads,
          created: r.followups_created,
          completed: r.followups_completed,
          calls_ending_followup_required: r.followup_required,
        }))
        .sort((x, y) => y.overdue_now - x.overdue_now);
      let overdue, overdueTotal;
      if (args.list_overdue) {
        // The Reports drill-down (063): open follow-ups past due now; the
        // CRM pages by 25 or 50, newest due first.
        const page = (n) =>
          rpc(ctx, "report_team_drilldown", {
            p_query: {
              metric: "followups_overdue_now",
              ...(agent ? { agent: agent.id } : {}),
              from: p.from_ts,
              to: p.to_ts,
              page: n,
              limit: 50,
            },
          });
        const res = await page(1);
        // The most overdue are on the last page.
        const last = Math.ceil((num(res?.count) ?? 0) / 50);
        const more = last > 1 ? await page(last) : null;
        overdue = [...(res?.data ?? []), ...(more?.data ?? [])]
          .map((r) => ({
            lead_no: leadNo(r.lead?.number),
            agent: text(r.record?.agent?.name ?? r.agent?.name, 60),
            due_at_iso: r.record?.due_at ?? r.at ?? null,
          }))
          .sort((x, y) =>
            String(x.due_at_iso).localeCompare(String(y.due_at_iso)),
          )
          .slice(0, args.limit ?? 10)
          .map(({ due_at_iso, ...r }) => ({
            ...r,
            due_at: when(due_at_iso),
            hours_overdue: due_at_iso
              ? Math.max(
                  0,
                  Math.floor((Date.now() - Date.parse(due_at_iso)) / 3600000),
                )
              : null,
          }));
        overdueTotal = num(res?.count);
      }
      return report({
        title: agent
          ? `Follow-ups: ${text(agent.name, 60)}`
          : "Follow-ups summary",
        period: periodShown(p),
        data: {
          now: {
            due: num(metrics?.due_followups),
            overdue: num(metrics?.overdue_followups),
          },
          in_period: { completed: num(metrics?.followups_completed) },
          agents: per,
          ...(overdue
            ? {
                overdue_followups: overdue,
                overdue_followups_total: overdueTotal,
              }
            : {}),
        },
        definitions: {
          due: summaryMetrics.due_followups,
          overdue: summaryMetrics.overdue_followups,
          completed: summaryMetrics.followups_completed,
          ...define(
            "followups_overdue_now",
            "followup_leads",
            "followups_created",
            "followups_completed",
            "followup_required",
          ),
        },
        records: overdue?.length ?? per.length,
      });
    },
  },
  {
    name: "get_site_visits_summary",
    title: "Site visits summary",
    description:
      "Site visits in a period (up to 92 days): scheduled, completed, cancelled and other statuses, per agent and per property location, and upcoming visits now. Optionally lists visits by CRM lead number and property.",
    input: z
      .object({
        ...range("this_month"),
        agent: agentRef.optional(),
        list: z
          .boolean()
          .optional()
          .describe("List the visits (default false)."),
        limit: limitField(10),
      })
      .strict(),
    async run(ctx, args) {
      const p = period(args, { maxDays: 92 });
      const agent = args.agent ? await findAgent(ctx, args.agent) : null;
      const [visits, metrics] = await Promise.all([
        rpc(ctx, "visit_calendar", {
          p_from: p.from_ts,
          p_to: p.to_ts,
          p_agent: agent?.id ?? null,
        }),
        rpc(ctx, "crm_metrics", {
          p_from: p.from_ts,
          p_to: p.to_ts,
          p_agent: agent?.id ?? null,
          p_source: null,
        }),
      ]);
      const list = Array.isArray(visits) ? visits : [];
      const count = (key) => {
        const m = new Map();
        for (const v of list) {
          const k = key(v) ?? "Unknown";
          const e = m.get(k) ?? { total: 0, by_status: {} };
          e.total++;
          e.by_status[v.status] = (e.by_status[v.status] ?? 0) + 1;
          m.set(k, e);
        }
        return [...m]
          .map(([name, e]) => ({ name, ...e }))
          .sort((x, y) => y.total - x.total);
      };
      const byStatus = {};
      for (const v of list) byStatus[v.status] = (byStatus[v.status] ?? 0) + 1;
      return report({
        title: agent
          ? `Site visits: ${text(agent.name, 60)}`
          : "Site visits summary",
        period: periodShown(p),
        data: {
          visits_in_period: list.length,
          by_status: byStatus,
          by_agent: count((v) => text(v.agent_name, 60)).slice(0, 50),
          by_location: count((v) => text(v.property_location, 60)).slice(0, 30),
          upcoming_scheduled_now: num(metrics?.scheduled_visits),
          completed_in_period: num(metrics?.completed_visits),
          ...(args.list
            ? {
                visits: list.slice(0, args.limit ?? 10).map((v) => ({
                  lead_no: leadNo(v.lead_no),
                  scheduled_at: when(v.scheduled_at),
                  status: v.status,
                  agent: text(v.agent_name, 60),
                  property: text(v.property_title, 60),
                  location: text(v.property_location, 60),
                  carried_over: Boolean(v.carried_over),
                })),
              }
            : {}),
        },
        definitions: {
          visits_in_period:
            "Visits scheduled in the period (by their scheduled time), any status, as the Site visits calendar shows them.",
          completed_in_period: summaryMetrics.completed_visits,
          upcoming_scheduled_now: summaryMetrics.scheduled_visits,
          carried_over:
            "A visit still open from an earlier assignment of the lead.",
        },
        records: args.list
          ? Math.min(list.length, args.limit ?? 10)
          : list.length,
      });
    },
  },
  {
    name: "get_deals_summary",
    title: "Deals summary",
    description:
      "Won deals and revenue for a period (company and per agent), the funnel for leads created in the period, lost leads by reason, source and agent, and results by lead source. Optionally one agent or one source.",
    input: z
      .object({
        ...range("this_month"),
        agent: agentRef.optional(),
        source: z
          .enum(["manual", "CSV", "Meta", "WhatsApp", "other"])
          .optional()
          .describe("Only leads from this source."),
      })
      .strict(),
    async run(ctx, args) {
      const p = period(args);
      const agent = args.agent ? await findAgent(ctx, args.agent) : null;
      const q = { p_from: p.from_ts, p_to: p.to_ts };
      const [metrics, funnel, lost, sources, agents] = await Promise.all([
        rpc(ctx, "crm_metrics", {
          ...q,
          p_agent: agent?.id ?? null,
          p_source: args.source ?? null,
        }),
        rpc(ctx, "report_funnel", {
          ...q,
          p_agent: agent?.id ?? null,
          p_source: args.source ?? null,
        }),
        rpc(ctx, "report_lost", {
          ...q,
          p_agent: agent?.id ?? null,
          p_source: args.source ?? null,
        }),
        rpc(ctx, "report_sources", { ...q, p_agent: agent?.id ?? null }),
        rpc(ctx, "report_agents", q),
      ]);
      const perAgent = (agents ?? [])
        .filter((a) =>
          agent ? a.agent_id === agent.id : a.won_deals > 0 || a.revenue > 0,
        )
        .map((a) => ({
          agent: text(a.name, 60),
          uid: a.uid,
          won_deals: num(a.won_deals),
          revenue_pkr: money(a.revenue),
          visits_completed: num(a.visits_completed),
        }))
        .sort((x, y) => (y.revenue_pkr ?? 0) - (x.revenue_pkr ?? 0));
      const named = (rows, key) =>
        (rows ?? []).map((r) => ({
          ...r,
          ...(r.name !== undefined ? { name: text(r.name, 60) } : {}),
          ...(r.agent_id ? { agent_id: undefined } : {}),
        }));
      return report({
        title: "Deals summary",
        period: periodShown(p),
        data: {
          won_deals: num(metrics?.won_deals),
          revenue_pkr: money(metrics?.revenue),
          by_agent: perAgent,
          funnel_for_leads_created_in_period: {
            total: funnel?.total ?? 0,
            lost: funnel?.lost ?? 0,
            stages: funnel?.stages ?? [],
          },
          lost_in_period: {
            total: lost?.total ?? 0,
            by_reason: named(lost?.by_reason),
            by_source: named(lost?.by_source),
            by_agent: named(lost?.by_agent),
          },
          by_source: (sources ?? []).map((s) => ({
            ...s,
            revenue: money(s.revenue),
          })),
        },
        definitions: {
          won_deals: summaryMetrics.won_deals,
          revenue_pkr: summaryMetrics.revenue + " Amounts in PKR.",
          by_agent: agentReportMetrics.won_deals,
          funnel_total: funnelWords.total,
          funnel_stages: funnelWords.stages,
          lost_in_period: funnelWords.lost_report,
          by_source: funnelWords.sources,
        },
        records: perAgent.length,
      });
    },
  },
  {
    name: "get_auto_assignment_status",
    title: "Auto Assign status",
    description:
      "Auto Assign now: on or off, batch size and rules, leads waiting and how long, today's assignments, receiving agents, capacity limits, the background job's last run, and any problem.",
    input: z.object({}).strict(),
    async run(ctx) {
      const s = await rpc(ctx, "auto_assign_status", {});
      const names = new Map(
        (s?.receivers ?? []).map((r) => [r.agent_id, r.name]),
      );
      const receivers = (s?.receivers ?? []).map((r) => ({
        agent: text(r.name, 60),
        can_receive: r.can_receive ?? null,
        eligibility_notes:
          Array.isArray(r.reasons) && r.reasons.length
            ? r.reasons.map((x) => text(x, 40))
            : null,
        share_percent: num(r.effective_percent ?? r.percent),
        received_today: num(r.received_today),
        open_leads: num(r.open_leads),
        never_called: num(r.uncalled),
        new_hire: r.new_hire ?? null,
        exception_until: when(r.exception_until),
      }));
      return report({
        title: "Auto Assign status",
        data: {
          state: s?.state ?? "off",
          batch_size: s?.batch_size ?? null,
          scope: s?.scope ?? null,
          active_since: when(s?.active_since),
          assigned_today: num(s?.today),
          next_batch: Array.isArray(s?.next)
            ? s.next.map((n) => ({
                agent: text(names.get(n.agent_id) ?? "An agent", 60),
                leads: num(n.count),
              }))
            : null,
          last_batch_at: when(s?.last_batch_at),
          waiting: s?.pending
            ? {
                waiting: s.pending.waiting,
                oldest_since: when(s.pending.oldest_at),
                over_1_day: s.pending.over_1_day,
                over_3_days: s.pending.over_3_days,
                can_receive_now: s.pending.can_receive,
                held_reason: text(s.pending.held_reason, 120),
                held_since: when(s.pending.held_since),
              }
            : null,
          counts: s?.counts ?? null,
          capacity_limits: s?.capacity ?? null,
          receivers,
          background_job: s?.worker
            ? {
                running: s.worker.running,
                last_run_at: when(s.worker.last_run_at),
                last_status: s.worker.last_status ?? null,
              }
            : null,
          problem: text(s?.problem, 200),
          last_error: text(s?.last_error, 200),
          last_error_at: when(s?.last_error_at),
          settings_changed_by: text(s?.updated_by_name, 60),
          settings_changed_at: when(s?.updated_at),
        },
        definitions: {
          state:
            "Whether Auto Assign is giving new leads to agents automatically.",
          waiting:
            "Leads waiting for Auto Assign now, how old the oldest is, and why they are held (if they are).",
          receivers:
            "Agents Auto Assign can give leads to, and whether each can receive now.",
          background_job:
            "The CRM background job that runs Auto Assign and when it last ran.",
        },
        records: receivers.length,
      });
    },
  },
  {
    name: "get_auto_shuffle_status",
    title: "Auto Shuffle status",
    description:
      "Auto Shuffle now: mode (off, shadow or live), run time and days, limits, excluded agents and receivers, the next run, and the latest runs with planned versus actually moved leads.",
    input: z
      .object({
        runs: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("How many recent runs to show (1-10, default 5)."),
      })
      .strict(),
    async run(ctx, args) {
      const [settings, runs] = await Promise.all([
        rpc(ctx, "shuffle_settings_get", {}),
        rpc(ctx, "shuffle_runs_list", {
          p_page: 1,
          p_page_size: args.runs ?? 5,
        }),
      ]);
      const {
        agents,
        receivers,
        excluded_agents,
        updated_by_name,
        updated_at,
        ...rules
      } = settings ?? {};
      // Receivers and excluded agents are saved as { agent_id } (updates 099
      // and 102). Name them from the active agents the settings list, then
      // from every agent, so a disabled one keeps their name.
      const nameOf = new Map(
        (agents ?? []).map((a) => [a.id, text(a.name, 60)]),
      );
      const idOf = (x) =>
        x && typeof x === "object" ? (x.agent_id ?? x.id ?? null) : x;
      const chosen = [...(receivers ?? []), ...(excluded_agents ?? [])].map(
        idOf,
      );
      if (chosen.some((id) => id && !nameOf.has(id))) {
        const { agents: everyone = [] } = (await agentList(ctx)) ?? {};
        for (const a of everyone)
          if (!nameOf.has(a.id))
            nameOf.set(
              a.id,
              text(a.name, 60) + (a.active ? "" : " (disabled)"),
            );
      }
      const names = (list) =>
        (list ?? []).map(
          (x) =>
            nameOf.get(idOf(x)) ??
            (x && typeof x === "object" && x.name
              ? text(x.name, 60)
              : "Former agent"),
        );
      return report({
        title: "Auto Shuffle status",
        data: {
          mode: settings?.mode ?? "off",
          rules,
          receivers: names(receivers),
          excluded_agents: names(excluded_agents),
          settings_changed_by: text(updated_by_name, 60),
          settings_changed_at: when(updated_at),
          today: runs?.today ?? null,
          next_run_on: runs?.next_run_on ?? null,
          run_window: runs
            ? { from: runs.run_at, until: runs.run_until }
            : null,
          background_job: runs
            ? {
                runs_auto_shuffle: runs.worker_runs_job,
                last_run_at: when(runs.job_last_run_at),
                last_status: runs.job_last_status ?? null,
              }
            : null,
          total_runs: runs?.total ?? 0,
          recent_runs: (runs?.runs ?? []).map((r) => ({
            run_on: r.run_on,
            at: when(r.created_at),
            trigger: r.trigger,
            started_by: text(r.actor, 60),
            status: r.status,
            planned: r.planned,
            moved: r.moved,
            skipped: r.skipped,
            more_waiting: r.more,
            reason: text(r.reason, 160),
            undone_at: when(r.undone_at),
          })),
        },
        definitions: {
          mode: "off: no shuffling; shadow: runs plan moves without moving anything; live: leads are moved.",
          planned_vs_moved: extra.planned_vs_moved,
          rules:
            "The saved Auto Shuffle settings (days, caps, cool-downs) as the Auto Shuffle page shows them.",
        },
        records: runs?.runs?.length ?? 0,
      });
    },
  },
  {
    name: "get_team_performance",
    title: "Team performance by team",
    description:
      "Teams (team lead and members) and each team's combined numbers for a period, from its members' Team performance rows, plus agents in no team and the company lead pool. Optionally one team by name.",
    input: z
      .object({
        ...range("this_month"),
        team: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .regex(/^[\p{L}\p{N} .'&-]+$/u)
          .optional()
          .describe("A team name (or part of it)."),
      })
      .strict(),
    async run(ctx, args) {
      const p = period(args);
      const [overview, { rows }] = await Promise.all([
        agentList(ctx),
        teamNumbers(ctx, p),
      ]);
      let teams = (overview?.teams ?? []).filter((t) => t.active !== false);
      if (args.team) {
        teams = teams.filter((t) => squash(t.name).includes(squash(args.team)));
        if (!teams.length)
          throw new ToolError(
            `No active team matches "${text(args.team, 40)}". Teams: ${(overview?.teams ?? []).map((t) => text(t.name, 40)).join(", ") || "none"}.`,
          );
      }
      const SUM = [
        "received",
        "calls",
        "answered",
        "leads_called",
        "first_calls",
        "on_time",
        "deadlines_missed",
        "interested",
        "followups_completed",
        "talk_minutes",
        "worked_minutes",
        "won_deals",
        "revenue_pkr",
        "visits_completed",
      ];
      const add = (list) => {
        const t = Object.fromEntries(
          SUM.map((k) => [k, list.reduce((s, r) => s + (r[k] ?? 0), 0)]),
        );
        t.answer_rate_percent = pct(t.answered, t.calls);
        t.overdue_followups_now = list.reduce(
          (s, r) => s + (r.now?.followups_overdue_now ?? 0),
          0,
        );
        return t;
      };
      const inTeam = new Set();
      const result = teams.map((t) => {
        const ids = new Set((t.members ?? []).map((m) => m.agent_id));
        ids.forEach((id) => inTeam.add(id));
        const members = rows.filter((r) => ids.has(r.id));
        return {
          team: text(t.name, 60),
          team_lead: t.lead ? text(t.lead.name, 60) : null,
          members: (t.members ?? []).map((m) => text(m.name, 60)),
          leads_allocated_now: t.leads ?? null,
          totals: add(members),
          by_member: members.map((r) => ({
            agent: r.agent,
            uid: r.uid,
            calls: r.calls,
            answered: r.answered,
            first_calls: r.first_calls,
            deadlines_missed: r.deadlines_missed,
            won_deals: r.won_deals,
          })),
        };
      });
      const loose = rows.filter((r) => r.active && !inTeam.has(r.id));
      return report({
        title: "Team performance",
        period: periodShown(p),
        data: {
          teams: result,
          ...(args.team
            ? {}
            : {
                agents_in_no_team: {
                  agents: loose.map((r) => r.agent),
                  totals: add(loose),
                },
              }),
          company_pool_leads_now: overview?.company_pool ?? null,
        },
        definitions: {
          ...TEAM_DEFINITIONS(),
          totals:
            "The team members' numbers added up (members as they are now).",
          leads_allocated_now:
            "The team's leads now: allocated, waiting for an agent, assigned, and conflicts.",
        },
        notes: (overview?.teams ?? []).length
          ? []
          : ["No teams are set up in the CRM yet; every agent is in no team."],
        records: result.length,
      });
    },
  },
  {
    name: "get_attendance_summary",
    title: "Attendance summary",
    description:
      "Attendance: today's snapshot (present, late, on leave, pending requests) and, for a period up to 62 days, each employee's present, late, leave, absent and incomplete days, attendance %, worked hours and early departures, with a daily trend.",
    input: z
      .object({
        ...range("this_month"),
        role: z
          .enum(["agent", "staff", "admin"])
          .optional()
          .describe("Only employees with this role."),
        include_employees: z
          .boolean()
          .optional()
          .describe("Include each employee's totals (default true)."),
      })
      .strict(),
    async run(ctx, args) {
      const p = period(args, { maxDays: 62 });
      const [today, range] = await Promise.all([
        rpc(ctx, "attendance_overview", {}),
        rpc(ctx, "attendance_period", {
          p_from: p.from,
          p_to: p.to,
          p_search: null,
          p_role: args.role ?? null,
          p_account: null,
        }),
      ]);
      const people = (range?.employees ?? []).map((e) => ({
        employee: text(e.name, 60),
        uid: e.uid,
        role: e.role,
        active: e.active,
        department: text(e.department?.name ?? e.department, 60),
        ...attendanceTotals(e),
      }));
      return report({
        title: "Attendance summary",
        period: periodShown(p),
        data: {
          today: {
            date: today?.date,
            workday: today?.is_workday,
            holiday: text(today?.holiday?.name ?? today?.holiday, 60),
            states: today?.states ?? {},
            punctuality: today?.punctuality ?? {},
            on_leave_today: today?.on_leave_today,
            pending_leave_requests: today?.pending_leave,
            pending_corrections: today?.pending_corrections,
            employees: today?.employees,
          },
          trend: range?.trend ?? [],
          ...(args.include_employees === false ? {} : { employees: people }),
        },
        definitions: {
          states:
            "Today's attendance state of each tracked employee (for example checked in, checked out, on leave, absent, not tracked).",
          attendance_percent:
            "Present days as a share of the employee's scheduled working days in the period, as Attendance management shows it.",
          incomplete_days: "Days checked in without a checkout.",
          trend:
            "Each day: how many employees were present, late, on leave, absent or incomplete.",
        },
        records: args.include_employees === false ? 0 : people.length,
      });
    },
  },
  {
    name: "get_attendance_times",
    title: "Attendance check-in and check-out times",
    description:
      "Check-in and check-out times from attendance, in Pakistan time. Name an employee (agent, staff or administrator, by name or UID) for each of their days in a period of up to 62 days: check-in, check-out, late minutes, worked hours, early departure and the day's state, with their totals and average check-in and check-out times. Without an employee: everyone's times for each day of a period of up to 7 days (default today).",
    input: z
      .object({
        employee: employeeRef.optional(),
        ...range("today"),
        role: z
          .enum(["agent", "staff", "admin"])
          .optional()
          .describe(
            "Without an employee: only employees with this role (for example agent).",
          ),
        late_only: z
          .boolean()
          .optional()
          .describe(
            "Only days with a late check-in (beyond the grace minutes).",
          ),
      })
      .strict(),
    async run(ctx, args) {
      const today = pkToday();
      if (args.employee) {
        const p = period(args, { maxDays: 62, fallback: "this_month" });
        const person = await findEmployee(ctx, args.employee);
        const result = await rpc(ctx, "attendance_employee", {
          p_user: person.id,
          p_from: p.from,
          p_to: p.to,
        });
        const days = (result?.days ?? [])
          .filter((d) => !args.late_only || d.punctuality === "late")
          .sort((a, b) => (a.day < b.day ? -1 : 1))
          .map((d) => ({
            date: d.day,
            weekday: weekday(d.day),
            ...attendanceDay(d),
          }));
        const employee = result?.employee ?? {};
        return report({
          title: "Attendance check-in and check-out times",
          period: periodShown(p),
          data: {
            employee: text(employee.name ?? person.name, 60),
            uid: employee.uid ?? person.uid,
            role: employee.role ?? person.role,
            active: employee.active ?? person.active,
            department: text(employee.department ?? person.department, 60),
            shift_now: shiftText(
              employee.shift?.shift_start,
              employee.shift?.shift_end,
            ),
            totals: attendanceTotals(result?.totals ?? {}),
            check_in_times: clockStats(days.map((d) => d.check_in)),
            check_out_times: clockStats(
              days.map((d) => (d.state === "checked_out" ? d.check_out : null)),
            ),
            days,
          },
          definitions: {
            ...ATTENDANCE_TIME_DEFINITIONS,
            check_in_times:
              "Average, earliest and latest check-in over the days listed.",
            check_out_times:
              "Average, earliest and latest check-out over the checked-out days listed.",
            totals:
              "The period's attendance totals, as Attendance management shows them.",
          },
          notes: [
            ...(days.length
              ? []
              : [
                  args.late_only
                    ? "No late check-ins in this period."
                    : "No attendance days in this period (attendance may not be tracked for this employee then).",
                ]),
            "Days off, upcoming days and days before attendance tracking are left out.",
          ],
          records: days.length,
        });
      }
      const p = period(args, { maxDays: 7, fallback: "today" });
      const dates = [];
      for (let d = p.from; d <= p.to && d <= today; d = addDays(d, 1))
        dates.push(d);
      const registers = await Promise.all(
        dates.map((day) =>
          rpc(ctx, "attendance_daily", {
            p_date: day,
            p_search: null,
            p_role: args.role ?? null,
            p_state: null,
            p_punctuality: args.late_only ? "late" : null,
            p_account: null,
            p_page: 1,
            p_limit: 1000,
          }),
        ),
      );
      let records = 0;
      const days = registers.map((r, i) => {
        const employees = (r?.data ?? [])
          .filter((d) => d.state !== "upcoming")
          .map((d) =>
            filled({
              employee: text(d.name, 60),
              uid: d.uid,
              role: d.role,
              disabled: d.account_active === false,
              ...attendanceDay(d),
            }),
          );
        records += employees.length;
        return {
          date: dates[i],
          weekday: weekday(dates[i]),
          states: r?.summary?.states ?? {},
          punctuality: r?.summary?.punctuality ?? {},
          employees,
        };
      });
      return report({
        title: "Attendance check-in and check-out times",
        period: periodShown(p),
        data: { days },
        definitions: {
          ...ATTENDANCE_TIME_DEFINITIONS,
          states:
            "How many tracked employees were in each state that day (every role, whatever the filters).",
        },
        notes: [
          ...(p.to > today ? ["Days after today are left out."] : []),
          ...(args.late_only
            ? ["Only late check-ins (beyond the grace minutes)."]
            : []),
          "Each day lists the employees whose attendance was tracked that day; name one employee for up to 62 days of their times.",
        ],
        records,
      });
    },
  },
  {
    name: "get_authorized_payroll_summary",
    title: "Payroll summary",
    description:
      "Salary & payroll for one month: the payroll's status and totals (employees, gross, deductions, net, problems to fix). Each employee's figures only when asked. Needs the payroll permission ticked when Claude was connected.",
    scope: "payroll.read",
    input: z
      .object({
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM")
          .describe("The payroll month, YYYY-MM."),
        include_employees: z
          .boolean()
          .optional()
          .describe(
            "Include each employee's gross, deductions and net (default false).",
          ),
      })
      .strict(),
    async run(ctx, args) {
      const o = await rpc(ctx, "payroll_overview", {
        p_month: args.month + "-01",
      });
      const rows = (o?.rows ?? []).slice(0, 200);
      return report({
        title: `Payroll: ${text(o?.month_name, 40) ?? args.month}`,
        data: {
          month: o?.month_name ?? args.month,
          payroll_status:
            o?.run?.status ??
            "not started (figures are estimates from current salaries, rules and attendance)",
          finalized_at: when(o?.run?.finalized_at),
          totals: o?.totals
            ? {
                ...o.totals,
                gross: money(o.totals.gross),
                deductions: money(o.totals.deductions),
                net: money(o.totals.net),
              }
            : null,
          slips_issued: o?.slips ?? 0,
          ...(args.include_employees
            ? {
                employees: rows.map((r) => ({
                  employee: text(r.employee?.name, 60),
                  uid: r.employee?.uid ?? null,
                  gross: money(r.totals?.gross),
                  deductions: money(r.totals?.deductions),
                  net: money(r.totals?.net),
                  problems_to_fix: num(r.blocking) ?? 0,
                })),
              }
            : {}),
        },
        definitions: {
          totals:
            "Employees in the payroll; gross, deductions and net in PKR; over_late / over_leave = employees charged for lateness or extra leave; blocking = employees with problems to fix before finalizing; pending corrections and absences awaiting review.",
          payroll_status:
            "draft, review, ready, finalized or locked; without a payroll the figures are the CRM's current estimate.",
        },
        notes: [
          "Payroll figures are confidential. Share them only with people entitled to see them.",
        ],
        records: args.include_employees ? rows.length : 0,
      });
    },
  },
];

function pipelineCounts(a) {
  return {
    hot: num(a.hot) ?? 0,
    warm: num(a.warm) ?? 0,
    cold: num(a.cold) ?? 0,
    none: num(a.none) ?? 0,
    contacted: num(a.contacted) ?? 0,
    followups_due: num(a.followups_due) ?? 0,
    followups_overdue: num(a.followups_overdue) ?? 0,
    earlier: num(a.earlier) ?? 0,
  };
}

// Only the validated arguments, for the activity log (never free text
// beyond names already checked by the schemas).
export const loggedArgs = (args) => {
  const out = {};
  for (const [k, v] of Object.entries(args ?? {}))
    out[k] = Array.isArray(v)
      ? v.slice(0, 8).map((x) => text(x, 60))
      : typeof v === "string"
        ? text(v, 60)
        : v;
  return out;
};
export { addDays };
