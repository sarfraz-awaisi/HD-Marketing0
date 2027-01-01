import { Router } from "express";
import { z } from "zod";
import {
  exportLimit,
  reportLimit,
  sensitiveLimit,
} from "../middleware/rateLimit.js";
import { uuid } from "../utils/validators.js";
import { attendanceRpc } from "./attendance.routes.js";
import { payrollMonthPdf, salarySlipPdf } from "../services/salarySlipPdf.js";
// Salary & payroll (update 105). The database functions decide who may see
// or change what (administrators; each employee their own figures and
// slips) and do every calculation in numeric. Amounts never go in a URL or
// a log line, and slips are rendered on request from the stored copy.
const UPDATE = "Salary & payroll needs CRM database update 105 after 104.";
const rpc = (db, name, args) => attendanceRpc(db, name, args, UPDATE);

const month = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Choose a month")
  .transform((m) => m + "-01");
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date");
const money = z
  .union([z.string(), z.number()])
  .transform(String)
  .refine((v) => /^\d{1,8}(\.\d{1,2})?$/.test(v), {
    message: "Enter an amount in rupees (at most 2 decimals)",
  });
const reason = z.string().trim().min(3).max(300);
const monthQuery = z.object({ month }).strict();
const optionalMonth = z.object({ month: month.optional() }).strict();

const salaryBody = z
  .object({
    effective_from: day,
    base_salary: money,
    salary_type: z.enum(["monthly", "fixed", "commission"]).default("monthly"),
    payroll_included: z.boolean().default(true),
    remarks: z.string().trim().max(300).optional(),
  })
  .strict();
const recurringBody = z
  .object({
    kind: z.enum(["allowance", "deduction"]),
    label: z.string().trim().min(2).max(60),
    amount: money,
    start_month: month,
    end_month: month.nullable().optional(),
  })
  .strict();
const adjustmentBody = z
  .object({
    month,
    kind: z.enum([
      "bonus",
      "allowance",
      "advance",
      "deduction",
      "recovery",
      "waiver",
    ]),
    amount: money.optional(),
    waiver_rule: z
      .enum(["late", "leave", "absence", "missed_checkout", "early_departure"])
      .optional(),
    waiver_day: day.optional(),
    reason,
    reference: z.string().trim().max(80).optional(),
  })
  .strict();
const absenceBody = z
  .object({ day, decision: z.enum(["unauthorized", "excused"]), reason })
  .strict();
const n = (min, max) => z.number().min(min).max(max);
const whole = (min, max) => z.number().int().min(min).max(max);
// Structured rule types only; the database checks every value again.
const rulesBody = z
  .object({
    late: z
      .object({
        enabled: z.boolean(),
        free_per_month: whole(0, 31),
        extra_grace_minutes: whole(0, 240),
        fine: n(0, 100000).nullable(),
        exclude_corrected: z.boolean(),
      })
      .partial()
      .strict(),
    leave: z
      .object({
        enabled: z.boolean(),
        free_per_month: whole(0, 31),
        free_paid: z.boolean(),
        extra_multiplier: n(0, 5).nullable(),
        types: z.array(z.enum(["casual", "sick", "emergency", "other"])),
        unpaid_deducts: z.boolean(),
      })
      .partial()
      .strict(),
    absence: z
      .object({ enabled: z.boolean(), multiplier: n(0, 5).nullable() })
      .partial()
      .strict(),
    missed_checkout: z
      .object({
        enabled: z.boolean(),
        fine: n(0, 100000).nullable(),
        serious_after: whole(1, 31),
      })
      .partial()
      .strict(),
    early_departure: z
      .object({
        enabled: z.boolean(),
        min_minutes: whole(1, 480),
        free_per_month: whole(0, 31),
        fine: n(0, 100000).nullable(),
      })
      .partial()
      .strict(),
    divisor: z.enum(["fixed_30", "calendar_days", "scheduled_days"]).nullable(),
    rounding: z.enum(["paisa", "rupee"]),
    show_estimate_to_employee: z.boolean(),
  })
  .partial()
  .strict();
const policyBody = z
  .object({
    scope: z.enum(["all", "role", "department", "employee"]),
    role: z.enum(["admin", "agent", "staff"]).optional(),
    department_id: uuid.optional(),
    employee_id: uuid.optional(),
    effective_from: day,
    rules: rulesBody,
    note: z.string().trim().max(300).optional(),
    confirm_started_month: z.boolean().optional(),
  })
  .strict();
const reasonBody = z.object({ reason }).strict();
const versionBody = z.object({ version: z.number().int().min(1) }).strict();
const moveBody = z
  .object({
    to: z.enum([
      "draft",
      "review",
      "ready",
      "finalized",
      "locked",
      "cancelled",
    ]),
    version: z.number().int().min(1),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();
const amendBody = z
  .object({
    employee_id: uuid,
    reason,
    reference: z.string().trim().max(80).optional(),
  })
  .strict();
const endBody = z.object({ end_month: month, reason }).strict();

// A slip as a download: private, never cached, named by its reference.
async function sendSlip(res, slip) {
  const pdf = salarySlipPdf(slip);
  res
    .set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="salary-slip-${slip.reference.replace(/[^A-Za-z0-9-]/g, "")}.pdf"`,
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
    })
    .send(pdf);
}

// Administrators (mounted behind adminOnly; the database checks again).
export function payrollAdminRouter(db) {
  const router = Router();
  const admin = (req, name, args = {}) =>
    rpc(db, name, { p_actor: req.user.id, ...args });
  const id = (req) => uuid.parse(req.params.id);
  router.get("/overview", reportLimit, async (req, res) => {
    const q = monthQuery.parse(req.query);
    res.json(await admin(req, "payroll_overview", { p_month: q.month }));
  });
  router.get("/staff", reportLimit, async (req, res) =>
    res.json(await admin(req, "payroll_staff")),
  );
  router.get("/employees/:id", reportLimit, async (req, res) => {
    const q = monthQuery.parse(req.query);
    res.json(
      await admin(req, "payroll_employee", {
        p_employee: id(req),
        p_month: q.month,
      }),
    );
  });
  router.post("/employees/:id/salary", sensitiveLimit, async (req, res) =>
    res.status(201).json(
      await admin(req, "payroll_contract_save", {
        p_employee: id(req),
        p_input: salaryBody.parse(req.body),
        p_request: req.id,
      }),
    ),
  );
  router.post("/salary/:id/withdraw", sensitiveLimit, async (req, res) =>
    res.json(
      await admin(req, "payroll_contract_withdraw", {
        p_id: id(req),
        p_reason: reasonBody.parse(req.body).reason,
        p_request: req.id,
      }),
    ),
  );
  router.post("/employees/:id/recurring", sensitiveLimit, async (req, res) =>
    res.status(201).json(
      await admin(req, "payroll_recurring_save", {
        p_employee: id(req),
        p_input: recurringBody.parse(req.body),
        p_request: req.id,
      }),
    ),
  );
  router.post("/recurring/:id/end", sensitiveLimit, async (req, res) => {
    const body = endBody.parse(req.body);
    res.json(
      await admin(req, "payroll_recurring_end", {
        p_id: id(req),
        p_end_month: body.end_month,
        p_reason: body.reason,
        p_request: req.id,
      }),
    );
  });
  router.post("/employees/:id/adjustments", sensitiveLimit, async (req, res) =>
    res.status(201).json(
      await admin(req, "payroll_adjustment_add", {
        p_employee: id(req),
        p_input: adjustmentBody.parse(req.body),
        p_request: req.id,
      }),
    ),
  );
  router.post("/adjustments/:id/void", sensitiveLimit, async (req, res) =>
    res.json(
      await admin(req, "payroll_adjustment_void", {
        p_id: id(req),
        p_reason: reasonBody.parse(req.body).reason,
        p_request: req.id,
      }),
    ),
  );
  router.post("/employees/:id/absences", sensitiveLimit, async (req, res) => {
    const body = absenceBody.parse(req.body);
    res.json(
      await admin(req, "payroll_absence_review", {
        p_employee: id(req),
        p_day: body.day,
        p_decision: body.decision,
        p_reason: body.reason,
        p_request: req.id,
      }),
    );
  });
  router.get("/rules", reportLimit, async (req, res) =>
    res.json(await admin(req, "payroll_policies")),
  );
  router.post("/rules", sensitiveLimit, async (req, res) =>
    res.status(201).json(
      await admin(req, "payroll_policy_save", {
        p_input: policyBody.parse(req.body),
        p_request: req.id,
      }),
    ),
  );
  router.post("/rules/:id/withdraw", sensitiveLimit, async (req, res) =>
    res.json(
      await admin(req, "payroll_policy_withdraw", {
        p_id: id(req),
        p_reason: reasonBody.parse(req.body).reason,
        p_request: req.id,
      }),
    ),
  );
  router.get("/runs", reportLimit, async (req, res) =>
    res.json(await admin(req, "payroll_runs")),
  );
  router.post("/runs", sensitiveLimit, async (req, res) =>
    res.status(201).json(
      await admin(req, "payroll_run_create", {
        p_month: monthQuery.parse(req.body).month,
        p_request: req.id,
      }),
    ),
  );
  router.post("/runs/:id/recalculate", sensitiveLimit, async (req, res) =>
    res.json(
      await admin(req, "payroll_run_recalc", {
        p_run: id(req),
        p_version: versionBody.parse(req.body).version,
        p_request: req.id,
      }),
    ),
  );
  router.post("/runs/:id/move", sensitiveLimit, async (req, res) => {
    const body = moveBody.parse(req.body);
    res.json(
      await admin(req, "payroll_run_move", {
        p_run: id(req),
        p_to: body.to,
        p_version: body.version,
        p_reason: body.reason || null,
        p_request: req.id,
      }),
    );
  });
  router.post("/runs/:id/amend", sensitiveLimit, async (req, res) => {
    const body = amendBody.parse(req.body);
    res.status(201).json(
      await admin(req, "payroll_amend", {
        p_run: id(req),
        p_employee: body.employee_id,
        p_reason: body.reason,
        p_reference: body.reference || null,
        p_request: req.id,
      }),
    );
  });
  router.get("/slips", reportLimit, async (req, res) => {
    const q = optionalMonth.parse(req.query);
    res.json(await admin(req, "payroll_slips", { p_month: q.month || null }));
  });
  router.get("/slips/:id/pdf", exportLimit, async (req, res) =>
    sendSlip(res, await admin(req, "payroll_slip", { p_slip: id(req) })),
  );
  // Every issued slip of one month in a single PDF: a summary page, then
  // each employee's full slip. Read through the same database functions as
  // one slip (administrators only), from the stored, finalized copies.
  router.get("/slips/pdf", exportLimit, async (req, res) => {
    const q = monthQuery.parse(req.query);
    const list = await admin(req, "payroll_slips", { p_month: q.month });
    const issued = (list || []).filter((s) => s.status === "issued");
    if (!issued.length)
      return res
        .status(404)
        .json({ error: "No salary slips have been issued for that month." });
    const slips = [];
    for (const s of issued)
      slips.push(await admin(req, "payroll_slip", { p_slip: s.id }));
    res
      .set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="salary-slips-${q.month.slice(0, 7)}.pdf"`,
        "Cache-Control": "no-store, private",
        "X-Content-Type-Options": "nosniff",
      })
      .send(payrollMonthPdf(slips));
  });
  return router;
}

// Every signed-in employee, for themselves only (req.user, never an id
// from the browser, except a slip id the database checks is theirs).
export function payrollSelfRouter(db) {
  const router = Router();
  const self = (req, name, args = {}) =>
    rpc(db, name, { p_actor: req.user.id, ...args });
  router.get("/", async (req, res) => {
    const q = monthQuery.parse(req.query);
    res.json(await self(req, "payroll_my", { p_month: q.month }));
  });
  router.get("/slips", async (req, res) =>
    res.json(await self(req, "payroll_my_slips")),
  );
  router.get("/slips/:id", async (req, res) =>
    res.json(
      await self(req, "payroll_slip", { p_slip: uuid.parse(req.params.id) }),
    ),
  );
  router.get("/slips/:id/pdf", exportLimit, async (req, res) =>
    sendSlip(
      res,
      await self(req, "payroll_slip", { p_slip: uuid.parse(req.params.id) }),
    ),
  );
  return router;
}
