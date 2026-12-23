import { z } from "zod";
import { normalizePhone } from "./phoneMask.js";
import { isPhoneCountry } from "./internationalPhone.js";
export const uuid = z.string().uuid();
export const mfaVerification = z
  .object({ factor_id: uuid, code: z.string().regex(/^\d{6}$/) })
  .strict();
export const mfaResetRequest = z.object({ confirm: z.literal(true) }).strict();
export const statuses = [
  "new",
  "contacted",
  "interested",
  "visit_scheduled",
  "visit_done",
  "negotiation",
  "won",
  "lost",
];
export const lostReasons = [
  "price",
  "location",
  "budget",
  "not_interested",
  "no_response",
  "bought_elsewhere",
  "wrong_number",
  "other",
];
const lossFields = {
  lost_reason: z.enum(lostReasons).nullable().optional(),
  lost_note: z.string().trim().max(500).nullable().optional(),
};
export const outcomes = [
  "No answer",
  "Busy",
  "Wrong number",
  "Number off",
  "Interested",
  "Not interested",
  "Follow-up required",
  "Site visit scheduled",
  "Deal discussion",
  "Closed lost",
];
export const tags = [
  "Hot lead",
  "Warm lead",
  "Cold lead",
  "Budget mismatch",
  "Location mismatch",
  "Ready to visit",
  "Ready to close",
];
// When a call ends with a promise to follow up, the follow-up is scheduled with
// the call so it appears under Follow-ups. Pakistan time, within a year.
export const followUpAt = z.iso.datetime({ offset: true }).refine(
  (value) => {
    const at = Date.parse(value);
    return at > Date.now() - 60000 && at < Date.now() + 366 * 86400000;
  },
  { message: "Choose a follow-up time in the future, within a year" },
);
export const followUpOutcome = "Follow-up required";
// A call saves at most one temperature, and only after a conversation
// (update 052). Its other tags are kept as they are.
export const temperatureTags = ["Hot lead", "Warm lead", "Cold lead"];
// Calls that did not connect (update 053 adds Number off: phone switched off).
const unansweredOutcomes = ["No answer", "Busy", "Wrong number", "Number off"];
function checkTemperature(data, ctx, answered) {
  const chosen = data.deal_tags.filter((tag) => temperatureTags.includes(tag));
  if (chosen.length > 1)
    ctx.addIssue({
      code: "custom",
      path: ["deal_tags"],
      message: "Choose one lead temperature: Hot, Warm or Cold",
    });
  else if (
    chosen.length &&
    (!answered || unansweredOutcomes.includes(data.outcome))
  )
    ctx.addIssue({
      code: "custom",
      path: ["deal_tags"],
      message: "Record a lead temperature only after speaking to the customer",
    });
}
export function manualCall(role) {
  return z
    .object({
      answered: z.boolean(),
      started_at: z.iso.datetime({ offset: true }),
      duration_minutes: z.number().int().min(0).max(120).optional(),
      duration_seconds: z.number().int().min(0).max(7200),
      outcome: z.enum(outcomes),
      notes: z.string().max(4000).default(""),
      deal_tags: z.array(z.enum(tags)).max(7).default([]),
      follow_up_at: followUpAt.optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      const total = (data.duration_minutes || 0) * 60 + data.duration_seconds;
      if (
        total > 7200 ||
        (data.duration_minutes !== undefined && data.duration_seconds > 59) ||
        (data.answered && total < 1)
      )
        ctx.addIssue({
          code: "custom",
          path: ["duration_seconds"],
          message: "Use a valid call duration up to 120 minutes",
        });
      if (!data.answered && !unansweredOutcomes.includes(data.outcome))
        ctx.addIssue({
          code: "custom",
          path: ["outcome"],
          message:
            "Choose No answer, Busy, Wrong number or Number off for an unanswered call",
        });
      if (data.answered && data.outcome === "Number off")
        ctx.addIssue({
          code: "custom",
          path: ["outcome"],
          message: "Number off is for a call that did not connect",
        });
      const started = Date.parse(data.started_at);
      const oldest = Date.now() - (role === "admin" ? 30 * 24 : 48) * 3600000;
      if (started > Date.now() + 120000 || started < oldest)
        ctx.addIssue({
          code: "custom",
          path: ["started_at"],
          message:
            role === "admin"
              ? "Log calls within the past 30 days"
              : "Log calls within the past 48 hours",
        });
      if (new Set(data.deal_tags).size !== data.deal_tags.length)
        ctx.addIssue({
          code: "custom",
          path: ["deal_tags"],
          message: "Choose distinct deal tags",
        });
      checkTemperature(data, ctx, data.answered);
    })
    .transform(({ duration_minutes, duration_seconds, ...data }) => ({
      ...data,
      duration_seconds: (duration_minutes || 0) * 60 + duration_seconds,
    }));
}
const text = z.string().max(4000),
  amount = z.coerce.number().min(0).max(1e13),
  time = z.iso.datetime({ offset: true });
const lead = z.object({
  name: text.min(1).max(200),
  email: z.union([z.email(), z.literal("")]).optional(),
  source: z
    .enum(["manual", "CSV", "Meta", "WhatsApp", "other"])
    .default("manual"),
  property_id: uuid.nullable().optional(),
  budget_min: amount.default(0),
  budget_max: amount.nullable().optional(),
  preferred_location: text.optional(),
});
export const leadCreate = lead
  .extend({
    phone: z.string().min(10).max(30),
    assigned_agent: uuid.nullable().optional(),
    // Update 068: the advertisement the lead came from, set once.
    ad_name: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((v) => v.budget_max == null || v.budget_max >= v.budget_min, {
    message: "Maximum budget must exceed minimum",
  });
// Update 111: an agent adds a lead to their own list. No agent to choose,
// no advertisement, and CSV and Meta stay for imports.
export const agentLeadCreate = lead
  .extend({
    phone: z.string().min(10).max(30),
    source: z.enum(["manual", "WhatsApp", "other"]).default("manual"),
  })
  .strict()
  .refine((v) => v.budget_max == null || v.budget_max >= v.budget_min, {
    message: "Maximum budget must exceed minimum",
  });
export const schemas = {
  leads: lead
    .partial()
    .extend({ status: z.enum(statuses).optional(), ...lossFields })
    .strict(),
  notes: z.object({ lead_id: uuid, body: text.min(1) }).strict(),
  calls: z
    .object({
      outcome: z.enum(outcomes),
      notes: text.default(""),
      deal_tags: z.array(z.enum(tags)).max(7).default([]),
      follow_up_at: followUpAt.optional(),
    })
    .strict(),
  followups: z
    .object({
      lead_id: uuid,
      due_at: time,
      notes: text.optional(),
      status: z.enum(["pending", "completed", "cancelled"]).default("pending"),
    })
    .strict(),
  visits: z
    .object({
      lead_id: uuid,
      property_id: uuid,
      scheduled_at: time,
      notes: text.optional(),
      status: z
        .enum(["scheduled", "completed", "cancelled", "no-show"])
        .default("scheduled"),
    })
    .strict(),
  deals: z
    .object({
      lead_id: uuid,
      property_id: uuid,
      stage: z.enum(["discussion", "negotiation", "won", "lost"]),
      expected_value: amount,
      close_date: z.iso.date().nullable().optional(),
      notes: text.optional(),
      ...lossFields,
    })
    .strict(),
  targets: z
    .object({
      agent_id: uuid,
      month: z.iso.date().refine((v) => v.endsWith("-01")),
      calls: z.coerce.number().int().min(0),
      visits: z.coerce.number().int().min(0),
      deals: z.coerce.number().int().min(0),
      revenue: amount,
    })
    .strict(),
  profiles: z
    .object({ name: text.min(1).optional(), active: z.boolean().optional() })
    .strict(),
};
// An edited call outcome. Separate from schemas.calls, which PATCH also
// uses with .partial(), so it can carry the temperature check.
export const callOutcome = schemas.calls.superRefine((data, ctx) =>
  checkTemperature(data, ctx, true),
);
// The country of a lead's number (update 065): a country's code from the
// phone-number library, or unknown for numbers placed in no one country.
const countryFilter = z
  .string()
  .refine((v) => v === "unknown" || isPhoneCountry(v), {
    message: "Choose a country from the list",
  })
  .optional();
// Update 108: one Pakistan day or several, both included (the day a lead was
// added for administrators, the day it was assigned to them for agents).
const leadDay = z.iso
  .date()
  .refine((day) => day >= "2000-01-01", { message: "Choose a valid date" })
  .optional();
const daysInOrder = [
  (q) => !(q.from && q.to && q.from > q.to),
  { message: "The first day must not be after the last day" },
];
// An agent's own leads (update 052): Assigned leads or the Lead pipeline.
// Search: a customer's name or contact number in any common format (053).
// Update 093: an agent's leads that are no longer theirs, read-only: search
// by name or HD number, and a page.
export const agentMovedQuery = z
  .object({
    search: z
      .string()
      .trim()
      .max(100)
      .regex(/^[\p{L}\p{N} @#()+._-]*$/u)
      .optional(),
    page: z.coerce.number().int().min(1).max(100000).default(1),
  })
  .strict();
export const agentLeadsQuery = z
  .object({
    view: z.enum(["assigned", "pipeline"]).default("assigned"),
    import_id: uuid.optional(),
    search: z
      .string()
      .trim()
      .max(100)
      .regex(/^[\p{L}\p{N} @#()+._-]*$/u)
      .optional(),
    status: z.enum(statuses).optional(),
    temperature: z.enum(["hot", "warm", "cold", "none"]).optional(),
    // The outcome of the lead's latest call (update 053).
    outcome: z.enum(outcomes).optional(),
    source: z.enum(["manual", "CSV", "Meta", "WhatsApp", "other"]).optional(),
    call: z.enum(["uncalled", "missed"]).optional(),
    // Leads that came to the agent from another agent (update 061).
    assignment: z.enum(["reassigned"]).optional(),
    country: countryFilter,
    sort: z
      .enum([
        "file",
        "activity",
        "added",
        "call_due",
        "contact",
        "followup",
        "temperature",
      ])
      .optional(),
    // Update 095: the focused Lead pipeline (Interested, Follow-up
    // required, Deal discussion, Site visit scheduled, or protected), by
    // outcome and protection; the database checks they go together.
    focus: z.enum(["pipeline"]).optional(),
    category: z
      .enum(["interested", "follow_up", "deal_discussion", "site_visit"])
      .optional(),
    protection: z
      .enum(["protected", "unprotected", "attention", "review"])
      .optional(),
    from: leadDay,
    to: leadDay,
    page: z.coerce.number().int().min(1).max(100000).default(1),
  })
  .strict()
  .refine(...daysInOrder);
// Administrators' All leads (update 057): search by a customer's name or
// contact number (as agents search) or an HD number written with HD; the
// filters apply together. An agent's leads are assigned ones. Update 058
// adds the latest call's outcome and the temperature, as in the Lead
// pipeline.
const agentList = z
  .string()
  .transform((s) => s.split(","))
  .pipe(
    z
      .array(uuid)
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length),
  )
  .optional();
export const adminLeadsQuery = z
  .object({
    search: z
      .string()
      .trim()
      .max(100)
      .regex(/^[\p{L}\p{N} @#()+._-]*$/u)
      .optional(),
    assignment: z.enum(["assigned", "unassigned"]).optional(),
    // Update 082: one agent, or up to 100 different agents separated by
    // commas.
    agent: agentList,
    // Update 084: the leads never assigned to any of these agents.
    never_assigned: agentList,
    // Update 063: not_connected, overdue with no answered call in the
    // current assignment. Update 082: never_called, no call outcome saved
    // by the lead's agent since receiving it.
    call: z
      .enum(["uncalled", "missed", "not_connected", "never_called"])
      .optional(),
    status: z.enum(statuses).optional(),
    lost_reason: z.enum(lostReasons).optional(),
    temperature: z.enum(["hot", "warm", "cold", "none"]).optional(),
    outcome: z.enum(outcomes).optional(),
    // Update 088: Never assigned (reassignable) leaves out the leads an
    // agent is working on, by the latest saved call outcome; outcomes keeps
    // any of the other five, separated by commas.
    reassignable: z
      .literal("true")
      .transform(() => true)
      .optional(),
    outcomes: z
      .string()
      .transform((s) => s.split(","))
      .pipe(
        z
          .array(
            z.enum([
              "No answer",
              "Busy",
              "Wrong number",
              "Number off",
              "Not interested",
            ]),
          )
          .min(1)
          .max(5)
          .refine((list) => new Set(list).size === list.length),
      )
      .optional(),
    // Update 090: Never Worked's Assigned but Never Called, no call outcome
    // saved by the lead's current agent since receiving it; agent is then
    // the current agents.
    agent_uncalled: z
      .literal("true")
      .transform(() => true)
      .optional(),
    source: z.enum(["manual", "CSV", "Meta", "WhatsApp", "other"]).optional(),
    import_id: uuid.optional(),
    // Update 098: one team's leads, or none (the company pool).
    team: z.union([uuid, z.literal("none")]).optional(),
    country: countryFilter,
    // Update 075: Lead usage, exactly 2–5 different agents.
    usage: z.enum(["2", "3", "4", "5"]).transform(Number).optional(),
    from: leadDay,
    to: leadDay,
    page: z.coerce.number().int().min(1).max(100000).default(1),
    // Update 086: Select all takes only the first leads of the list, as
    // many as asked (update 087).
    first: z.coerce.number().int().min(1).max(100000).optional(),
  })
  .strict()
  .refine(...daysInOrder)
  .refine((q) => !(q.agent && q.assignment === "unassigned"), {
    message: "An agent's leads are assigned leads",
  })
  .refine((q) => !(q.outcome && q.outcomes), {
    message: "Choose the call outcomes in one filter",
  })
  .refine(
    (q) =>
      !(
        q.agent_uncalled &&
        (q.never_assigned || q.call || q.assignment === "unassigned")
      ),
    { message: "Choose one Never Worked category" },
  );
// Administrators' Lead pipeline (update 055): the agents, by name or UID,
// then one agent's pipeline, current or earlier contacts.
const pipelineSearch = z
  .string()
  .trim()
  .max(100)
  .regex(/^[\p{L}\p{N} @#()+._-]*$/u)
  .optional();
export const pipelineAgentsQuery = z
  .object({
    search: pipelineSearch,
    page: z.coerce.number().int().min(1).max(100000).default(1),
  })
  .strict();
// Lead pipeline export: one temperature of every agent's leads.
export const pipelineExportQuery = z
  .object({
    temperature: z.enum(["hot", "warm", "cold"]),
    format: z.enum(["csv", "xlsx"]).default("csv"),
  })
  .strict();
export const agentPipelineQuery = z
  .object({
    view: z.enum(["current", "earlier"]).default("current"),
    search: pipelineSearch,
    temperature: z.enum(["hot", "warm", "cold", "none"]).optional(),
    outcome: z.enum(outcomes).optional(),
    country: countryFilter,
    page: z.coerce.number().int().min(1).max(100000).default(1),
  })
  .strict()
  .refine((q) => q.view === "current" || (!q.temperature && !q.outcome), {
    message: "Earlier contacts are searched by name or phone only",
  });
export const listQuery = z
  .object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    search: z
      .string()
      .max(100)
      .regex(/^[\p{L}\p{N} @._-]*$/u)
      .optional(),
    status: z.string().max(30).optional(),
    lost_reason: z.enum(lostReasons).optional(),
    source: z.enum(["manual", "CSV", "Meta", "WhatsApp", "other"]).optional(),
    agent: uuid.optional(),
    method: z.enum(["manual", "mock", "provider"]).optional(),
    import_id: uuid.optional(),
    sort: z
      .enum(["created_at", "name", "updated_at", "call_due_at", "due_at"])
      .default("created_at"),
    direction: z.enum(["asc", "desc"]).default("desc"),
    view: z
      .enum(["pending", "due", "overdue", "upcoming", "completed", "cancelled"])
      .optional(),
    call: z.enum(["uncalled", "missed"]).optional(),
  })
  .strict();
const reviewKind = z.enum(["missed", "idle"]);
export const leadReviewQuery = z
  .object({
    kind: reviewKind.default("missed"),
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(10),
    agent: uuid.optional(),
  })
  .strict();
const reviewLeads = z
  .array(uuid)
  .min(1)
  .max(500)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "Choose each lead once",
  });
export const leadReviewKeep = z
  .object({ lead_ids: reviewLeads, kind: reviewKind })
  .strict();
export const leadReviewReassign = z
  .object({
    lead_ids: reviewLeads,
    kind: reviewKind,
    mode: z.enum(["agent", "unassign"]),
    agent_id: uuid.optional(),
  })
  .strict()
  .refine((v) => (v.mode === "agent") === Boolean(v.agent_id), {
    message: "Choose an agent, or Unassigned without an agent",
    path: ["agent_id"],
  });
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const minutesOf = (value) =>
  Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
export const workSettings = z
  .object({
    work_days: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, {
        message: "Choose each day once",
      }),
    work_start: clock,
    work_end: clock,
    first_call_grace_minutes: z.number().int().min(0).max(600),
    idle_days: z.number().int().min(1).max(90),
  })
  .strict()
  .refine((v) => minutesOf(v.work_end) > minutesOf(v.work_start), {
    message: "The working day must end after it starts",
    path: ["work_end"],
  })
  .refine(
    (v) =>
      v.first_call_grace_minutes <=
      minutesOf(v.work_end) - minutesOf(v.work_start),
    {
      message: "The last-call window must fit inside the working day",
      path: ["first_call_grace_minutes"],
    },
  );
const offsetTime = z.iso.datetime({ offset: true });
export const calendarQuery = z
  .object({ from: offsetTime, to: offsetTime, agent: uuid.optional() })
  .strict()
  .refine(
    (v) =>
      Date.parse(v.from) < Date.parse(v.to) &&
      Date.parse(v.to) - Date.parse(v.from) <= 62 * 86400000,
    { message: "Choose a range of at most 62 days", path: ["to"] },
  );
export const visitConflictQuery = z
  .object({ lead_id: uuid, at: offsetTime, exclude: uuid.optional() })
  .strict();
const periods = ["day", "week", "month"];
// Weeks start on Monday; monthly targets start on the 1st (calendar dates).
const periodStartValid = (period, start) => {
  if (!start) return true;
  const day = new Date(start + "T00:00:00Z");
  return period === "week"
    ? day.getUTCDay() === 1
    : period === "month"
      ? start.endsWith("-01")
      : true;
};
// Goals left out are saved as 0 (not tracked).
const goal = z.number().int().min(0).max(1000000).optional();
const targetFields = {
  agent_id: uuid,
  period: z.enum(periods),
  period_start: z.iso.date(),
  calls: goal,
  visits: goal,
  deals: goal,
  leads_contacted: goal,
  followups_completed: goal,
  revenue: z.number().min(0).max(1e13).optional(),
};
const periodMessage = {
  message: "Weekly targets start on a Monday and monthly targets on the 1st",
  path: ["period_start"],
};
export const targetCreate = z
  .object(targetFields)
  .strict()
  .refine((v) => periodStartValid(v.period, v.period_start), periodMessage);
export const targetUpdate = z
  .object(targetFields)
  .partial()
  .strict()
  .refine(
    (v) =>
      !v.period_start ||
      !v.period ||
      periodStartValid(v.period, v.period_start),
    periodMessage,
  );
export const targetQuery = z
  .object({
    period: z.enum(periods).optional(),
    start: z.iso.date().optional(),
    current: z.enum(["true", "false"]).optional(),
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export const targetCopy = z
  .object({ period: z.enum(periods), start: z.iso.date() })
  .strict()
  .refine((v) => periodStartValid(v.period, v.start), {
    ...periodMessage,
    path: ["start"],
  });
export const insightQuery = z
  .object({
    from: offsetTime,
    to: offsetTime,
    agent: uuid.optional(),
    source: z.enum(["manual", "CSV", "Meta", "WhatsApp", "other"]).optional(),
  })
  .strict()
  .refine((v) => Date.parse(v.from) < Date.parse(v.to), {
    message: "Date range must be increasing",
    path: ["to"],
  });
// Team reports (update 063): a period of up to a year; day by day for up to
// 62 days; and the records behind a number. The database checks the
// metrics and ranges again.
const teamRange = {
  from: offsetTime,
  to: offsetTime,
};
const increasing = (v) => Date.parse(v.from) < Date.parse(v.to);
export const teamReportQuery = z
  .object(teamRange)
  .strict()
  .refine(increasing, {
    message: "Date range must be increasing",
    path: ["to"],
  });
export const teamDaysQuery = z
  .object({ ...teamRange, agent: uuid.optional() })
  .strict()
  .refine(increasing, {
    message: "Date range must be increasing",
    path: ["to"],
  });
// Team performance export (update 071): the table as shown, for all agents
// or one, and the agent-name search.
export const teamExportQuery = z
  .object({
    ...teamRange,
    agent: uuid.optional(),
    search: z.string().trim().max(100).optional(),
  })
  .strict()
  .refine(increasing, {
    message: "Date range must be increasing",
    path: ["to"],
  });
export const teamRecordsQuery = z
  .object({
    ...teamRange,
    metric: z.string().regex(/^[a-z_]{1,40}$/),
    agent: uuid.optional(),
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce
      .number()
      .int()
      .refine((n) => n === 25 || n === 50)
      .default(25),
  })
  .strict()
  .refine(increasing, {
    message: "Date range must be increasing",
    path: ["to"],
  });
// Report drill-down (update 050). The database checks which metrics, keys
// and filters each report has; "none" as a key means "not set" (for example
// lost leads without an agent).
export const reportDrilldownQuery = z
  .object({
    report: z.enum(["summary", "sources", "agents", "funnel", "lost", "today"]),
    metric: z.string().regex(/^[a-z_]{1,40}$/),
    key: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .optional(),
    from: offsetTime,
    to: offsetTime,
    agent: uuid.optional(),
    source: z.enum(["manual", "CSV", "Meta", "WhatsApp", "other"]).optional(),
    search: z.string().max(100).optional(),
    status: z.enum(statuses).optional(),
    owner: z.union([uuid, z.literal("none")]).optional(),
    sort: z.enum(["recent", "created", "activity", "call"]).optional(),
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce
      .number()
      .int()
      .refine((v) => v === 25 || v === 50)
      .default(25),
  })
  .strict()
  .refine((v) => Date.parse(v.from) < Date.parse(v.to), {
    message: "Date range must be increasing",
    path: ["to"],
  });
export const notificationRead = z
  .object({ ids: z.array(uuid).min(1).max(100).optional() })
  .strict();

const requireLostReason = (value) =>
  (value.status ?? value.stage) !== "lost" || Boolean(value.lost_reason);
const lostReasonError = {
  message: "Choose a lost reason",
  path: ["lost_reason"],
};
export const leadUpdate = schemas.leads
  .extend({
    phone: z.string().min(10).max(30).optional(),
    assigned_agent: uuid.nullable().optional(),
  })
  .strict()
  .refine(requireLostReason, lostReasonError);
// Update 054: a corrected customer name, as the database checks it: single
// spaces, 1 to 100 characters with at least one letter, and not a
// placeholder such as Unknown or N/A.
const namePlaceholders = new Set([
  "unknown",
  "n/a",
  "na",
  "n.a.",
  "none",
  "null",
  "nil",
  "no name",
  "noname",
  "-",
  "--",
  ".",
  "?",
  "customer",
  "client",
]);
export const leadName = z
  .object({
    name: z
      .string()
      .transform((v) => v.replace(/\s+/g, " ").trim())
      .pipe(
        z
          .string()
          .min(1, "Enter the customer's name")
          .max(100, "Use a name of up to 100 characters")
          .refine(
            (v) => !/\p{Cc}/u.test(v),
            "Use letters, spaces and ordinary punctuation only",
          )
          .refine((v) => /\p{L}/u.test(v), "Enter a name with letters")
          .refine(
            (v) => !namePlaceholders.has(v.toLowerCase()),
            "Enter the customer's real name",
          ),
      ),
  })
  .strict();
export const agentLeadUpdate = schemas.leads
  .pick({ status: true, lost_reason: true, lost_note: true })
  .strict()
  .refine(requireLostReason, lostReasonError);
export const dealCreate = schemas.deals.refine(
  requireLostReason,
  lostReasonError,
);
export const dealUpdate = schemas.deals
  .partial()
  .refine(requireLostReason, lostReasonError);

export const phoneRevealQuery = z.object({}).strict();
export const securityAlertsQuery = z
  .object({
    page: listQuery.shape.page,
    limit: listQuery.shape.limit,
    view: z.enum(["unreviewed", "reviewed", "all"]).default("unreviewed"),
    severity: z.enum(["info", "warning", "critical"]).optional(),
  })
  .strict();
export const reviewSecurityAlert = z
  .object({ reviewed: z.literal(true) })
  .strict();
export const loginHistoryQuery = z
  .object({
    page: listQuery.shape.page,
    limit: listQuery.shape.limit,
    user: uuid.optional(),
    outcome: z.enum(["success", "failed", "locked"]).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

export const accountVerification = z.object({}).strict();

export const leadIds = z
  .array(uuid)
  .min(1)
  .max(500)
  .refine((ids) => new Set(ids).size === ids.length, "Choose distinct leads");
// Update 087: what administrators do with selected leads takes any number;
// the server sends them to the database 500 at a time. 20,000 only guards
// the server against oversized requests.
export const manyLeadIds = z
  .array(uuid)
  .min(1)
  .max(20000)
  .refine((ids) => new Set(ids).size === ids.length, "Choose distinct leads");
// Delete instantly's review (update 071): up to 2,000 leads selected in
// Deleted leads; they are then erased 250 at a time.
export const erasePreviewIds = z
  .array(uuid)
  .min(1)
  .max(2000)
  .refine((ids) => new Set(ids).size === ids.length, "Choose distinct leads");
// Update 098: sales teams. Team names as department names; a team's leads
// any number at a time, 500 to each database call.
const teamName = z.string().trim().min(2).max(60);
export const teamCreate = z
  .object({ name: teamName, lead_id: uuid.nullable().optional() })
  .strict();
export const teamUpdate = z
  .object({ name: teamName.optional(), active: z.boolean().optional() })
  .strict()
  .refine(
    (body) => body.name !== undefined || body.active !== undefined,
    "Choose what to change",
  );
export const teamLeadChoice = z.object({ agent_id: uuid.nullable() }).strict();
export const teamMemberAdd = z.object({ agent_id: uuid }).strict();
export const teamMove = z
  .object({
    to_team_id: uuid.nullable(),
    apply: z.boolean().default(false),
    token: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .optional(),
  })
  .strict();
export const teamAllocation = z
  .object({ lead_ids: manyLeadIds, team_id: uuid.nullable() })
  .strict();
// Update 098: a Team Lead gives their team's leads to one member of it.
export const teamAssign = z
  .object({ lead_ids: leadIds, agent_id: uuid })
  .strict();
export const bulkAssignment = z
  .object({
    lead_ids: leadIds,
    mode: z.enum(["agent", "round_robin", "unassign"]),
    agent_id: uuid.nullable().optional(),
  })
  .strict()
  .refine(
    (body) => (body.mode === "agent" ? !!body.agent_id : !body.agent_id),
    "Choose an agent only for direct assignment",
  );
// Assigning selected leads that have no agent (update 057): to one agent or
// round-robin; leads that have an agent are never taken from them.
export const unassignedAssignment = z
  .object({
    lead_ids: manyLeadIds,
    mode: z.enum(["agent", "round_robin"]),
    agent_id: uuid.optional(),
  })
  .strict()
  .refine((body) => (body.mode === "agent") === !!body.agent_id, {
    message: "Choose an agent only for direct assignment",
  });
// Moving selected leads to one agent, whoever has them now (update 060).
export const selectedAssignment = z
  .object({ lead_ids: leadIds, agent_id: uuid })
  .strict();
// Sharing selected leads among chosen agents in turn, or giving them to one
// (update 062). The token is the preview's: the plan is carried out only if
// nothing changed since.
export const leadDistribution = z
  .object({
    // Update 087: any number, 500 to each database call.
    lead_ids: manyLeadIds,
    agent_ids: z
      .array(uuid)
      .min(1, "Choose at least one agent")
      .max(50)
      .refine(
        (ids) => new Set(ids).size === ids.length,
        "Choose distinct agents",
      ),
    token: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .optional(),
    // Update 082: from a Never called list, leads their agent has called
    // since stay with that agent.
    never_called: z.boolean().optional(),
    // Update 084: from the Never assigned page, each lead goes only to an
    // agent it has never had.
    never_assigned: z.boolean().optional(),
    // Update 090, Never Worked only: uncalled, from Assigned but Never
    // Called (leads their agent has called since stay); quotas, how many
    // leads to take from each current agent (from: null for unassigned
    // leads). A source left out, or 0, gives none.
    uncalled: z.boolean().optional(),
    quotas: z
      .array(
        z
          .object({
            from: uuid.nullable(),
            take: z.number().int().min(0).max(20000),
          })
          .strict(),
      )
      .max(200)
      .refine(
        (list) => new Set(list.map((q) => q.from)).size === list.length,
        "Enter each agent's number once",
      )
      .optional(),
  })
  .strict()
  .refine((b) => !(b.never_called && b.never_assigned), {
    message: "Choose one kind of list",
  })
  .refine((b) => b.never_assigned || !(b.uncalled || b.quotas), {
    message: "Choose one kind of list",
  });
// Update 091: automatic lead distribution. Each agent once, a percentage
// above 0 and up to 100 with at most two decimals, adding up to exactly 100
// (worked out in hundredths, so 33.33 + 33.33 + 33.34 is exact).
const hundredths = (n) => Math.round(n * 100);
// Update 100: the receiving limits (each agent's not called yet, open and
// received today) and whether they apply. Optional: unchanged when absent.
const autoAssignCapacity = z
  .object({
    protection: z.boolean(),
    uncalled_cap: z.number().int().min(1).max(2000),
    open_cap: z.number().int().min(1).max(5000),
    daily_cap: z.number().int().min(1).max(500),
  })
  .strict();
const autoAssignFields = {
  batch_size: z.number().int().min(1).max(500),
  scope: z.enum(["new", "backlog"]),
  capacity: autoAssignCapacity.optional(),
  agents: z
    .array(
      z
        .object({
          agent_id: uuid,
          percent: z
            .number()
            .gt(0)
            .max(100)
            .refine(
              (p) => Math.abs(p * 100 - hundredths(p)) < 1e-6,
              "Use at most two decimals",
            ),
        })
        .strict(),
    )
    .min(1, "Choose at least one agent")
    .max(50)
    .refine(
      (list) => new Set(list.map((a) => a.agent_id)).size === list.length,
      "Choose each agent once",
    )
    .refine(
      (list) => list.reduce((n, a) => n + hundredths(a.percent), 0) === 10000,
      "The percentages must add up to exactly 100",
    ),
};
export const autoAssignPreview = z.object(autoAssignFields).strict();
export const autoAssignSave = z
  .object({
    ...autoAssignFields,
    version: z.number().int().min(0),
    state: z.enum(["on", "off", "paused"]),
  })
  .strict();
export const autoAssignState = z
  .object({ state: z.enum(["on", "off", "paused"]) })
  .strict();
// Update 100: an administrator's exception for one agent: Activate (counts
// as active) or Hold (receives nothing), for 1 to 14 days, with a reason.
export const receiverException = z
  .object({
    agent_id: uuid,
    kind: z.enum(["activate", "hold"]),
    purpose: z.enum(["assign", "shuffle", "both"]),
    days: z.number().int().min(1).max(14),
    reason: z.string().trim().min(5).max(300),
  })
  .strict();
// Attendance (update 040). Self-service bodies never carry a user id: the
// employee always comes from the verified session.
const isoDay = z.iso.date();
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const clockMinutes = (v) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5));
export const attendanceStates = [
  "checked_in",
  "checked_out",
  "incomplete",
  "absent",
  "not_checked_in",
  "leave",
  "holiday",
  "day_off",
  "upcoming",
  "not_employed",
  "not_tracked",
];
const pageFields = {
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
const peopleFilters = {
  search: z
    .string()
    .trim()
    .max(100)
    .regex(/^[\p{L}\p{N} .'-]*$/u)
    .optional(),
  role: z.enum(["admin", "agent", "staff"]).optional(),
  account: z.enum(["active", "inactive"]).optional(),
};
export const attendanceRange = z
  .object({ from: isoDay, to: isoDay })
  .strict()
  .refine((v) => v.from <= v.to, {
    message: "The range must end on or after its start",
    path: ["to"],
  });
export const leaveCreate = z
  .object({
    leave_type: z.enum(["casual", "sick", "emergency", "unpaid", "other"]),
    start_date: isoDay,
    end_date: isoDay,
    reason: z.string().trim().min(3).max(500),
  })
  .strict()
  .refine((v) => v.start_date <= v.end_date, {
    message: "The leave must end on or after its start date",
    path: ["end_date"],
  });
export const correctionCreate = z
  .object({
    attendance_date: isoDay,
    correction_type: z.enum([
      "missing_check_in",
      "missing_check_out",
      "incorrect_check_in",
      "incorrect_check_out",
    ]),
    requested_check_in_at: z.iso.datetime({ offset: true }).optional(),
    requested_check_out_at: z.iso.datetime({ offset: true }).optional(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict()
  .refine((v) => v.requested_check_in_at || v.requested_check_out_at, {
    message: "Enter the corrected time",
    path: ["requested_check_in_at"],
  });
export const requestReview = z
  .object({
    decision: z.enum(["approved", "rejected"]),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export const requestListQuery = z
  .object({
    status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
    user: uuid.optional(),
    ...pageFields,
  })
  .strict();
export const attendanceDailyQuery = z
  .object({
    date: isoDay,
    state: z.enum(attendanceStates).optional(),
    punctuality: z.enum(["on_time", "within_grace", "late"]).optional(),
    ...peopleFilters,
    page: pageFields.page,
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
export const attendanceWeekQuery = z
  .object({ week_start: isoDay, ...peopleFilters })
  .strict()
  .refine((v) => new Date(v.week_start + "T00:00:00Z").getUTCDay() === 1, {
    message: "Weeks start on a Monday",
    path: ["week_start"],
  });
export const attendanceMonthQuery = z
  .object({
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    ...peopleFilters,
  })
  .strict();
export const attendanceExportQuery = z
  .object({
    type: z.enum(["daily", "weekly", "monthly"]),
    format: z.enum(["csv", "xlsx"]).default("csv"),
    date: isoDay.optional(),
    week_start: isoDay.optional(),
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional(),
    state: z.enum(attendanceStates).optional(),
    punctuality: z.enum(["on_time", "within_grace", "late"]).optional(),
    ...peopleFilters,
  })
  .strict()
  .refine(
    (v) =>
      (v.type === "daily" && v.date) ||
      (v.type === "weekly" &&
        v.week_start &&
        new Date(v.week_start + "T00:00:00Z").getUTCDay() === 1) ||
      (v.type === "monthly" && v.month),
    { message: "Choose the date, week (Monday) or month to export" },
  );
export const holidayCreate = z
  .object({
    holiday_date: isoDay,
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).optional(),
  })
  .strict();
export const holidayQuery = z
  .object({ year: z.coerce.number().int().min(2000).max(2100) })
  .strict();
export const attendancePolicy = z
  .object({
    name: z.string().trim().min(1).max(80),
    shift_start: hhmm,
    shift_end: hhmm,
    work_days: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, {
        message: "Choose each day once",
      }),
    grace_minutes: z.number().int().min(0).max(120),
    effective_from: isoDay,
  })
  .strict()
  .refine((v) => clockMinutes(v.shift_end) > clockMinutes(v.shift_start), {
    message: "The shift must end after it starts",
    path: ["shift_end"],
  })
  .refine(
    (v) =>
      v.grace_minutes < clockMinutes(v.shift_end) - clockMinutes(v.shift_start),
    {
      message: "The grace period must be shorter than the shift",
      path: ["grace_minutes"],
    },
  );
// Administrator entries for earlier days (update 042). The SQL function
// decides each date (day off, existing attendance, grace) and reports it.
export const attendanceManageDay = z
  .object({ user: uuid, date: isoDay })
  .strict();
export const attendanceManage = z
  .object({
    user_id: uuid,
    entries: z
      .array(
        z
          .object({
            date: isoDay,
            // clear removes an entered day so it is no longer counted.
            status: z.enum([
              "present",
              "late",
              "half_day",
              "absent",
              "leave",
              "clear",
            ]),
            check_in: hhmm.optional(),
            check_out: hhmm.optional(),
            leave_type: z
              .enum(["casual", "sick", "emergency", "unpaid", "other"])
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(31),
    reason: z.string().trim().max(300).optional(),
    replace: z.boolean().default(false),
    dry_run: z.boolean().default(false),
  })
  .strict()
  .refine(
    (v) => new Set(v.entries.map((e) => e.date)).size === v.entries.length,
    { message: "Enter each date once", path: ["entries"] },
  );
// Audit history filters (update 043). Module and action type names are
// checked against the audit catalog by the route.
export const auditQuery = z
  .object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    sort: z.enum(["newest", "oldest"]).default("newest"),
    from: isoDay.optional(),
    to: isoDay.optional(),
    module: z
      .string()
      .regex(/^[a-z]{1,30}$/)
      .optional(),
    kind: z
      .string()
      .regex(/^[a-z]{1,30}$/)
      .optional(),
    actor: uuid.optional(),
    search: z.string().trim().max(100).optional(),
  })
  .strict()
  .refine((v) => !v.from || !v.to || v.from <= v.to, {
    message: "The date range must end on or after its start",
    path: ["to"],
  });
// Property inventory (update 041). Bodies never carry an owner: the signed-in
// account decides whether a property is company or private agent inventory.
export const propertyTypes = [
  "House",
  "Apartment",
  "Residential Plot",
  "Portion",
  "Farmhouse",
  "Shop",
  "Office",
  "Commercial Plot",
  "Warehouse",
  "Building",
  "Land",
  "Other",
];
export const propertyStatuses = [
  "available",
  "reserved",
  "sold",
  "rented",
  "archived",
];
export const areaUnits = ["sq ft", "sq yd", "marla", "kanal", "acre"];
export const provinces = [
  "Punjab",
  "Sindh",
  "Khyber Pakhtunkhwa",
  "Balochistan",
  "Islamabad Capital Territory",
  "Gilgit-Baltistan",
  "Azad Jammu and Kashmir",
];
export const amenities = [
  "electricity",
  "gas",
  "water",
  "sewerage",
  "internet",
  "boundary_wall",
  "security",
  "corner",
  "park_facing",
  "main_road",
  "lift",
  "backup_power",
  "solar",
  "servant_quarter",
  "basement",
  "lawn",
  "drawing_room",
  "store_room",
];
// Update 046: the kinds of units or spaces a property or building offers.
// The same identifiers, order and labels as the database (046) and
// client/src/lib/inventory.js; a test keeps the three equal.
export const buildingCategories = [
  { value: "residential_1_bed", label: "Residential — 1 Bedroom" },
  { value: "residential_2_bed", label: "Residential — 2 Bedrooms" },
  { value: "residential_3_bed", label: "Residential — 3 Bedrooms" },
  { value: "hotel_apartment_1_bed", label: "Hotel Apartments — 1 Bedroom" },
  { value: "hotel_apartment_2_bed", label: "Hotel Apartments — 2 Bedrooms" },
  { value: "hotel_apartment_3_bed", label: "Hotel Apartments — 3 Bedrooms" },
  { value: "commercial_outlet", label: "Commercial Outlets / Retail Shops" },
  { value: "workspace", label: "Office Spaces / Workspaces" },
];
const optionalText = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => v || null);
const roomCount = (max) => z.number().int().min(0).max(max).nullable();
const ownerPhone = z
  .string()
  .trim()
  .max(30)
  .nullable()
  .transform((v, ctx) => {
    if (!v) return null;
    try {
      return normalizePhone(v);
    } catch {
      ctx.addIssue({ code: "custom", message: "Use a valid phone number" });
      return z.NEVER;
    }
  });
const propertyFields = {
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000),
  type: z.enum(propertyTypes),
  purpose: z.enum(["sale", "rent"]),
  availability: z.enum(propertyStatuses),
  price: z.coerce.number().min(0).max(1e13),
  price_negotiable: z.boolean(),
  price_notes: optionalText(300),
  area: z.coerce.number().positive().max(1e9),
  area_unit: z.enum(areaUnits),
  province: z.enum(provinces).nullable(),
  city: z.string().trim().min(1).max(80),
  area_society: optionalText(120),
  block_sector: optionalText(60),
  street: optionalText(120),
  plot_number: optionalText(40),
  address: optionalText(300),
  map_url: optionalText(500).refine((v) => !v || /^https:\/\/\S+$/.test(v), {
    message: "Use a map link that starts with https://",
  }),
  bedrooms: roomCount(50),
  bathrooms: roomCount(50),
  kitchens: roomCount(20),
  floors: roomCount(200),
  // Update 054: -2 Basement, -1 Lower ground, 0 Ground, then 1 to 200.
  floor_level: z.number().int().min(-2).max(200).nullable(),
  parking_spaces: roomCount(100),
  property_age: roomCount(200),
  furnishing: z.enum(["unfurnished", "semi_furnished", "furnished"]).nullable(),
  construction_status: z
    .enum([
      "new",
      "ready",
      "needs_renovation",
      "under_construction",
      "grey_structure",
    ])
    .nullable(),
  amenities: z
    .array(z.enum(amenities))
    .max(20)
    .refine((list) => new Set(list).size === list.length, {
      message: "Choose each amenity once",
    }),
  building_categories: z
    .array(z.enum(buildingCategories.map((c) => c.value)))
    .max(20)
    .refine((list) => new Set(list).size === list.length, {
      message: "Choose each building category once",
    }),
  owner_contact: z
    .object({
      owner_name: optionalText(120),
      owner_phone: ownerPhone,
      owner_alt_phone: ownerPhone,
      owner_notes: optionalText(1000),
      share_with_agents: z.boolean(),
    })
    .partial()
    .strict()
    .nullable(),
};
const statusMatchesPurpose = {
  check: (v) =>
    !(v.availability === "sold" && v.purpose === "rent") &&
    !(v.availability === "rented" && v.purpose === "sale"),
  error: {
    message: "Use Sold for sale listings and Rented for rent listings",
    path: ["availability"],
  },
};
// A floor number above the building's total floors (both sent) is refused;
// the database checks the saved record as a whole.
const floorWithinBuilding = {
  check: (v) =>
    v.floor_level == null || v.floors == null || v.floor_level <= v.floors,
  error: {
    message: "The floor cannot be above the building's total floors",
    path: ["floor_level"],
  },
};
export const propertyCreate = z
  .object(propertyFields)
  .partial()
  .required({
    title: true,
    type: true,
    purpose: true,
    price: true,
    area: true,
    area_unit: true,
    city: true,
  })
  .strict()
  .refine(statusMatchesPurpose.check, statusMatchesPurpose.error)
  .refine(floorWithinBuilding.check, floorWithinBuilding.error);
// Only the fields sent change. expected_updated_at is the updated_at the
// editor loaded; a newer save by someone else is then refused (HTTP 409).
export const propertyUpdate = z
  .object({
    ...propertyFields,
    expected_updated_at: z.iso.datetime({ offset: true }),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== "expected_updated_at"), {
    message: "Change at least one detail",
  })
  .refine(statusMatchesPurpose.check, statusMatchesPurpose.error)
  .refine(floorWithinBuilding.check, floorWithinBuilding.error);
const blankAsMissing = (schema) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional());
const filterText = z
  .string()
  .trim()
  .max(100)
  .regex(/^[\p{L}\p{N} @.,#/'_-]*$/u);
const priceFilter = z.coerce.number().min(0).max(1e13);
export const inventoryQuery = z
  .object({
    scope: z.enum(["company", "mine", "agent"]).default("company"),
    agent: blankAsMissing(uuid),
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    search: blankAsMissing(filterText),
    type: blankAsMissing(z.enum(propertyTypes)),
    purpose: blankAsMissing(z.enum(["sale", "rent"])),
    status: blankAsMissing(z.enum(propertyStatuses)),
    city: blankAsMissing(filterText.max(80)),
    min_price: blankAsMissing(priceFilter),
    max_price: blankAsMissing(priceFilter),
    sort: z
      .enum(["newest", "oldest", "price_low", "price_high", "updated", "title"])
      .default("newest"),
    covers: z.enum(["true", "false"]).optional(),
  })
  .strict()
  .refine((v) => (v.scope === "agent") === Boolean(v.agent), {
    message: "Choose an agent only for an agent's inventory",
    path: ["agent"],
  })
  .refine(
    (v) =>
      v.min_price === undefined ||
      v.max_price === undefined ||
      v.min_price <= v.max_price,
    {
      message: "The minimum price must not exceed the maximum",
      path: ["max_price"],
    },
  );
export const inventoryAgentsQuery = z
  .object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    search: blankAsMissing(filterText),
  })
  .strict();
export const photoOrder = z
  .object({
    photo_ids: z
      .array(uuid)
      .min(1)
      .max(20)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "List each picture once",
      }),
  })
  .strict();
// Daily tasks, reports and checkout requests (update 045). The database
// checks the same limits and every rule that depends on the date or role.
const taskText = (max) => z.string().trim().max(max);
const taskCategory = z.enum([
  "calls",
  "follow_ups",
  "site_visits",
  "listings",
  "meetings",
  "documents",
  "media",
  "technical",
  "operations",
  "other",
]);
const taskPriority = z.enum(["low", "normal", "high", "urgent"]);
export const taskCreate = z
  .object({
    scope: z.enum(["team", "individual"]),
    title: z.string().trim().min(3).max(120),
    description: taskText(1000).optional(),
    instructions: taskText(1000).optional(),
    category: taskCategory.optional(),
    priority: taskPriority.default("normal"),
    kind: z.enum(["measurable", "simple"]),
    target_quantity: z.coerce.number().int().min(1).max(100000).optional(),
    unit: z.string().trim().min(1).max(30).optional(),
    task_date: isoDay.optional(),
    due_on: isoDay.optional(),
    assignees: z.array(uuid).min(1).max(200).optional(),
    all_agents: z.boolean().optional(),
    // Update 047: every active staff member, or whole departments.
    all_staff: z.boolean().optional(),
    departments: z.array(uuid).min(1).max(20).optional(),
    client_key: uuid,
    allow_duplicate: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.all_agents ||
      v.all_staff ||
      v.departments?.length ||
      v.assignees?.length,
    {
      message: "Choose who gets this task",
      path: ["assignees"],
    },
  )
  .refine(
    (v) => v.kind === "simple" || (v.target_quantity != null && v.unit != null),
    {
      message: "A measurable task needs a target and a unit",
      path: ["target_quantity"],
    },
  );
export const taskUpdate = z
  .object({
    title: z.string().trim().min(3).max(120).optional(),
    description: taskText(1000).optional(),
    instructions: taskText(1000).optional(),
    category: taskCategory.or(z.literal("")).optional(),
    priority: taskPriority.optional(),
    target_quantity: z.coerce.number().int().min(1).max(100000).optional(),
    unit: z.string().trim().min(1).max(30).optional(),
    due_on: isoDay.optional(),
    add_assignees: z.array(uuid).min(1).max(200).optional(),
    expected_updated_at: z.string().optional(),
  })
  .strict();
export const taskProgress = z
  .object({
    quantity: z.coerce.number().int().min(0).max(1000000).optional(),
    status: z.enum(["pending", "in_progress", "completed"]).optional(),
    note: taskText(500).optional(),
  })
  .strict()
  .refine((v) => v.quantity != null || v.status != null, {
    message: "Enter a quantity or a status",
  });
export const taskReport = z
  .object({
    date: isoDay.optional(),
    remarks: taskText(1000).optional(),
    amend: z.boolean().default(false),
  })
  .strict();
export const taskVerify = z
  .object({
    status: z.enum(["confirmed", "adjusted", "not_done"]),
    quantity: z.coerce.number().int().min(0).max(1000000).optional(),
    note: taskText(500).optional(),
  })
  .strict();
export const taskReason = z
  .object({ reason: taskText(300).optional() })
  .strict();
export const taskNote = z.object({ note: taskText(500).optional() }).strict();
export const checkoutRequest = z
  .object({
    kind: z.enum(["early", "emergency"]),
    reason: taskText(500).optional(),
  })
  .strict()
  .refine((v) => v.kind === "early" || (v.reason || "").length >= 5, {
    message: "Tell the administrator briefly what happened",
    path: ["reason"],
  });
export const checkoutDecision = z
  .object({
    decision: z.enum(["approve", "reject"]),
    note: taskText(300).optional(),
    waive_report: z.boolean().default(false),
  })
  .strict();
const taskPage = {
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
export const taskListQuery = z
  .object({
    scope: z.enum(["team", "individual"]).optional(),
    from: isoDay.optional(),
    to: isoDay.optional(),
    status: z.enum(["open", "cancelled"]).optional(),
    user: uuid.optional(),
    search: z.string().trim().max(100).optional(),
    ...taskPage,
  })
  .strict();
export const taskReportsQuery = z
  .object({
    from: isoDay.optional(),
    to: isoDay.optional(),
    user: uuid.optional(),
    status: z.enum(["submitted", "reviewed"]).optional(),
    ...taskPage,
  })
  .strict();
export const checkoutListQuery = z
  .object({
    status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
    kind: z.enum(["early", "emergency"]).optional(),
    user: uuid.optional(),
    from: isoDay.optional(),
    to: isoDay.optional(),
    ...taskPage,
  })
  .strict();
export const taskPerformanceQuery = z
  .object({
    from: isoDay,
    to: isoDay,
    user: uuid.optional(),
    department: uuid.optional(),
  })
  .strict()
  .refine((v) => v.from <= v.to, {
    message: "The range must end on or after its start",
    path: ["to"],
  });
export const taskOverviewQuery = z.object({ date: isoDay.optional() }).strict();
export const taskSettings = z
  .object({ rules_from: isoDay.nullable() })
  .strict();
export const taskMissingQuery = z
  .object({ from: isoDay.optional(), to: isoDay.optional() })
  .strict()
  .refine((v) => !v.from || !v.to || v.from <= v.to, {
    message: "The range must end on or after its start",
    path: ["to"],
  });
// Employee management (update 047): every account with its department, job
// title, joining date and shift. Roles and access stay in Accounts.
const employeeRole = z.enum(["admin", "agent", "staff"]);
export const employeesQuery = z
  .object({
    ...pageFields,
    search: z
      .string()
      .trim()
      .max(100)
      .regex(/^[\p{L}\p{N} @.'_-]*$/u)
      .optional(),
    role: employeeRole.optional(),
    department: uuid.or(z.literal("none")).optional(),
    account: z.enum(["active", "inactive"]).optional(),
    attendance: z
      .enum([
        "present",
        "late",
        "absent",
        "leave",
        "not_checked_in",
        "checked_in",
        "checked_out",
        "incomplete",
        "day_off",
        "holiday",
        "not_tracked",
      ])
      .optional(),
    tasks: z.enum(["none", "incomplete", "complete"]).optional(),
  })
  .strict();
const jobTitle = z
  .string()
  .trim()
  .max(80)
  .nullable()
  .transform((v) => v || null);
export const employeeUpdate = z
  .object({
    department_id: uuid.nullable(),
    job_title: jobTitle,
    joined_on: isoDay.nullable(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, {
    message: "Change at least one detail",
  });
const clockTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time such as 09:30");
// Shift timings (update 048). A timing applies from a date (today or later)
// until the next change; inherit ends an employee's, department's or role's
// own timing from that date. Shifts end after they start on the same day:
// overnight shifts are not supported.
const shiftFields = {
  effective_from: isoDay.optional(),
  inherit: z.boolean().optional(),
  shift_start: clockTime.optional(),
  shift_end: clockTime.optional(),
  work_days: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
  grace_minutes: z.number().int().min(0).max(120).optional(),
  reason: z
    .string()
    .trim()
    .max(300)
    .optional()
    .transform((v) => v || undefined),
  expected_version: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
};
const shiftComplete = (v) =>
  v.inherit ||
  (v.shift_start && v.shift_end && v.work_days && v.grace_minutes != null);
// Times that don't end after they start are refused by the database, which
// explains that overnight shifts are not supported.
const shiftRules = (schema, message) =>
  schema.refine(shiftComplete, { message });
// Every save and withdrawal starts from the version that was shown.
export const shiftEdit = shiftRules(
  z
    .object({
      ...shiftFields,
      label: z.string().trim().min(1).max(60).optional(),
      expected_version: shiftFields.expected_version.unwrap(),
    })
    .strict(),
  "Enter the shift times, working days and grace period",
);
export const shiftDefaultEdit = shiftRules(
  z
    .object({
      ...shiftFields,
      expected_version: shiftFields.expected_version.unwrap(),
    })
    .strict(),
  "Enter the shift times, working days and grace period",
);
export const shiftEmployeesQuery = z
  .object({
    ...pageFields,
    search: z
      .string()
      .trim()
      .max(100)
      .regex(/^[\p{L}\p{N} @.'_+-]*$/u)
      .optional(),
    role: employeeRole.optional(),
    department: uuid.or(z.literal("none")).optional(),
    source: z.enum(["individual", "department", "role", "company"]).optional(),
    account: z.enum(["active", "inactive"]).optional(),
  })
  .strict();
export const shiftVersion = z
  .object({ version: shiftFields.expected_version.unwrap() })
  .strict();
export const shiftHistoryQuery = z
  .object({
    ...pageFields,
    search: z
      .string()
      .trim()
      .max(100)
      .regex(/^[\p{L}\p{N} @.'_+-]*$/u)
      .optional(),
    scope: z.enum(["individual", "role", "department"]).optional(),
    status: z
      .enum(["current", "planned", "ended", "replaced", "withdrawn"])
      .optional(),
    user: uuid.optional(),
  })
  .strict();
const departmentFields = {
  name: z.string().trim().min(2).max(60),
  sort_order: z.number().int().min(0).max(10000),
  active: z.boolean(),
};
export const departmentCreate = z
  .object(departmentFields)
  .partial({ sort_order: true, active: true })
  .strict();
export const departmentUpdate = z
  .object(departmentFields)
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, {
    message: "Change at least one detail",
  });

// Dealer affiliate network (update 049). The database trims, checks and
// normalizes the details again and gives the messages people see; these only
// bound the shape and size of what is sent.
const dealerText = (max) => z.string().max(max);
const dealerOptional = (max) => dealerText(max).nullable().optional();
const dealerFields = {
  name: dealerText(240),
  phone: dealerText(40),
  address: dealerText(600),
  company_name: dealerOptional(240),
  city: dealerOptional(160),
  area: dealerOptional(240),
  notes: dealerOptional(2000),
};
export const dealerCreate = z
  .object({ client_key: uuid, ...dealerFields })
  .strict();
// Only the details sent change; expected_updated_at is the updated_at the
// administrator saw.
export const dealerUpdate = z
  .object({
    expected_updated_at: z.iso.datetime({ offset: true }),
    ...dealerFields,
    name: dealerFields.name.optional(),
    phone: dealerFields.phone.optional(),
    address: dealerFields.address.optional(),
  })
  .strict();
export const dealerReason = z
  .object({ reason: z.string().max(1000).optional() })
  .strict();
// Update 059. An agent's Edit of their own dealer: every detail as the form
// shows it, and the version edited (the waiting changes' updated_at if any,
// else the dealer's).
export const dealerChanges = z
  .object({
    expected_updated_at: z.iso.datetime({ offset: true }),
    ...dealerFields,
  })
  .strict();
// Approving or rejecting a new dealer, from the version reviewed.
export const dealerDecision = z
  .object({
    reason: z.string().max(1000).optional(),
    expected_updated_at: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
// Approving or rejecting an approved dealer's waiting changes: the versions
// of the changes and of the dealer the administrator reviewed.
export const dealerChangeDecision = z
  .object({
    reason: z.string().max(1000).optional(),
    expected_updated_at: z.iso.datetime({ offset: true }),
    expected_dealer_updated_at: z.iso.datetime({ offset: true }),
  })
  .strict();
// Administrators' bulk actions on selected dealers: Delete, or Approve or
// Reject pending dealers, each from the version selected.
export const dealerBulk = z
  .object({
    action: z.enum(["delete", "approve", "reject"]),
    dealers: z
      .array(
        z
          .object({
            id: uuid,
            expected_updated_at: z.iso.datetime({ offset: true }),
          })
          .strict(),
      )
      .min(1)
      .max(200)
      .refine((list) => new Set(list.map((d) => d.id)).size === list.length, {
        message: "Choose each dealer once",
      }),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();
export const dealerListQuery = z
  .object({
    ...pageFields,
    status: z.enum(["pending", "approved", "rejected"]).optional(),
    search: z.string().trim().max(100).optional(),
    sort: z.enum(["newest", "oldest", "name", "updated"]).optional(),
    agent: uuid.optional(),
    view: z.enum(["active", "deleted"]).optional(),
    duplicates: z.enum(["true", "false"]).optional(),
    // Approved dealers with changes waiting for review (update 059).
    changes: z.enum(["true", "false"]).optional(),
  })
  .strict();
export const dealerPhoneQuery = z
  .object({ phone: z.string().trim().min(1).max(40), except: uuid.optional() })
  .strict();
// Daily KPIs (update 070). The database checks everything again.
const kpiRuleFields = {
  frequency: z.enum(["day", "week"]),
  answer_type: z.enum(["yes_no", "number"]),
  target: z.number().int().min(1).max(10000),
  // Update 076: a Yes/No KPI's expected answer. What each CRM source can
  // measure is checked by the database, which knows the KPI's source.
  expected: z.enum(["yes", "no"]),
  active: z.boolean(),
  agent_ids: z.array(uuid).min(1).max(500).nullable(),
};
const kpiFields = {
  title: z.string().trim().min(1).max(80),
  question: z.string().trim().min(1).max(300),
  description: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .transform((v) => v || null),
  position: z.number().int().min(0).max(1000),
  ...kpiRuleFields,
};
const yesNoTarget = (v) =>
  v.answer_type !== "yes_no" || v.target === undefined || v.target === 1;
export const kpiCreate = z
  .object(kpiFields)
  .partial({
    description: true,
    position: true,
    target: true,
    expected: true,
    active: true,
    agent_ids: true,
  })
  .strict()
  .refine(yesNoTarget, {
    message: "A Yes/No KPI's target is Yes",
    path: ["target"],
  })
  .refine((v) => v.answer_type !== "number" || v.target !== undefined, {
    message: "Choose a target from 1 to 10,000",
    path: ["target"],
  });
export const kpiUpdate = z
  .object(kpiFields)
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "Change something" })
  .refine(yesNoTarget, {
    message: "A Yes/No KPI's target is Yes",
    path: ["target"],
  });
export const kpiArchive = z.object({ archived: z.boolean() }).strict();
export const kpiAnswers = z
  .object({
    answers: z
      .array(
        z
          .object({
            kpi_id: uuid,
            answer: z.union([z.boolean(), z.number().int().min(0).max(1000)]),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .refine((a) => new Set(a.map((x) => x.kpi_id)).size === a.length, {
        message: "Answer each KPI once",
      }),
  })
  .strict();
const kpiRange = {
  from: z.iso.date(),
  to: z.iso.date(),
  agent: uuid.optional(),
};
const inOrder = (v) => v.from <= v.to;
export const kpiReportQuery = z
  .object(kpiRange)
  .strict()
  .refine(inOrder, { message: "Choose a start before the end" });
export const kpiMyQuery = z.object({ day: z.iso.date().optional() }).strict();
// Update 072: evidence for KPIs the CRM fills in, and its review. Links are
// checked again by evidenceLink, and everything by the database.
const reviewReason = z
  .string()
  .trim()
  .max(300)
  .nullable()
  .optional()
  .transform((v) => v || null);
export const kpiEvidenceLink = z
  .object({
    kind: z.enum(["social", "video"]),
    url: z.string().trim().min(1).max(600),
  })
  .strict();
export const kpiVisitPhoto = z
  .object({
    project: z.string().trim().min(2).max(120),
    visit_date: z.iso.date(),
  })
  .strict();
const kpiListFields = {
  agent: uuid.optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
};
const listInOrder = (v) => !v.from || !v.to || v.from <= v.to;
export const kpiEvidenceQuery = z
  .object({
    ...kpiListFields,
    kind: z.enum(["social", "video", "visit"]).optional(),
    status: z.enum(["pending", "approved", "rejected"]).optional(),
  })
  .strict()
  .refine(listInOrder, { message: "Choose a start before the end" });
export const kpiInventoryQuery = z
  .object({
    ...kpiListFields,
    status: z.enum(["pending", "verified", "rejected"]).optional(),
  })
  .strict()
  .refine(listInOrder, { message: "Choose a start before the end" });
export const kpiEvidenceReview = z
  .object({ status: z.enum(["approved", "rejected"]), reason: reviewReason })
  .strict();
// "pending" clears an earlier decision.
export const kpiInventoryReview = z
  .object({
    status: z.enum(["verified", "rejected", "pending"]),
    reason: reviewReason,
  })
  .strict();
// Updates 073 and 074: lead export, one lead file at a time (or the leads
// with no file), its leads assigned to an agent now. The database checks
// everything again. Latest call outcome, contacted and worked are the
// agent's own calls, as in the Lead pipeline.
export const leadExportFilters = z
  .object({
    file: uuid.optional(),
    no_file: z.literal(true).optional(),
    agent: uuid.optional(),
    temperature: z.enum(["hot", "warm", "cold", "none"]).optional(),
    status: z.enum(statuses).optional(),
    outcome: z.enum(outcomes).optional(),
    contacted: z.enum(["yes", "no"]).optional(),
    worked: z.enum(["yes", "no"]).optional(),
  })
  .strict()
  .refine((f) => !f.file !== !f.no_file, {
    message: "Choose one lead file",
  });
export const leadExportRequest = z
  .object({ filters: leadExportFilters })
  .strict();

// Update 095: protected Lead pipeline, Do Not Contact and follow-up reasons.
// The database checks every one of these again.
const reasonText = (min, max) => z.string().trim().min(min).max(max);
export const protectBody = z
  .object({ note: z.string().trim().max(2000).optional() })
  .strict();
export const unprotectBody = z
  .object({ reason: z.string().trim().max(500).optional() })
  .strict();
export const protectionReview = z
  .object({
    action: z.enum(["keep", "extend", "release"]),
    reason: reasonText(10, 1000),
    review_after: z.iso.date().optional(),
  })
  .strict()
  .refine((data) => data.action !== "extend" || data.review_after, {
    message: "Choose the next review date",
    path: ["review_after"],
  });
export const protectionListQuery = z
  .object({
    agent: uuid.optional(),
    state: z.enum(["active", "attention", "review", "flagged"]).optional(),
    category: z
      .enum(["interested", "follow_up", "deal_discussion", "site_visit"])
      .optional(),
    search: z
      .string()
      .trim()
      .max(100)
      .regex(/^[\p{L}\p{N} @#()+._-]*$/u)
      .optional(),
    page: z.coerce.number().int().min(1).max(100000).default(1),
  })
  .strict();
export const contactBlockBody = z
  .object({ reason: reasonText(5, 500) })
  .strict();
export const contactBlockClear = z
  .object({ reason: reasonText(10, 500) })
  .strict();
export const contactBlocksQuery = z
  .object({
    status: z.enum(["open", "cleared", "all"]).default("open"),
    search: z
      .string()
      .trim()
      .max(100)
      .regex(/^[\p{L}\p{N} @#()+._-]*$/u)
      .optional(),
    page: z.coerce.number().int().min(1).max(100000).default(1),
  })
  .strict();
// Why a follow-up's time changed, sent with the follow-up form's change.
export const followUpChangeReason = z
  .object({
    change_reason: z.enum(["customer_requested", "internal"]),
    change_note: z.string().trim().max(500).optional(),
  })
  .strict();
