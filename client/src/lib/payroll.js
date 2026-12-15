import { todayPk } from "./calendar";
// Salary & payroll (update 105). The server computes every amount in
// numeric; the browser only formats what it receives (no money arithmetic).

// 60000 or "1234.5" → "Rs 60,000.00". Null (not computed, or hidden) → "—".
export function rupees(value) {
  if (value === null || value === undefined || value === "") return "—";
  const text = String(value);
  const negative = text.startsWith("-");
  const [whole, cents = ""] = text.replace(/^-/, "").split(".");
  return `${negative ? "−" : ""}Rs ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${(cents + "00").slice(0, 2)}`;
}

export const currentMonth = () => todayPk().slice(0, 7);
export function shiftMonth(month, n) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}
export const monthLabel = (month) =>
  new Date(month.slice(0, 7) + "-01T00:00:00Z").toLocaleDateString("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

export const RUN_STEPS = [
  ["draft", "Draft"],
  ["review", "Attendance review"],
  ["ready", "Ready for approval"],
  ["finalized", "Finalized"],
  ["locked", "Locked"],
];
export const runStatusLabel = (status) =>
  status === "cancelled"
    ? "Cancelled"
    : RUN_STEPS.find(([key]) => key === status)?.[1] || "Not started";

export const RULE_LABELS = {
  base: "Basic salary",
  late: "Late arrival",
  leave: "Leave",
  absence: "Absence",
  missed_checkout: "Missed checkout",
  early_departure: "Early departure",
  recurring: "Every month",
  adjustment: "One-time",
};
export const ITEM_STATUS = {
  charged: "Charged",
  free: "Free (allowance)",
  waived: "Waived",
  recorded: "Recorded, no deduction",
  needs_divisor: "Needs the daily-rate divisor",
  pending_review: "Waiting for review",
  excused: "Excused",
};
export const DIVISORS = [
  ["", "Not chosen (part months and day-rate deductions wait)"],
  ["fixed_30", "30-day month (salary ÷ 30)"],
  ["calendar_days", "Calendar days of the month"],
  ["scheduled_days", "Scheduled work days of the month"],
];
export const ADJUSTMENT_KINDS = [
  ["bonus", "Bonus"],
  ["allowance", "One-time allowance"],
  ["advance", "Advance paid"],
  ["deduction", "One-time deduction"],
  ["recovery", "Advance recovery"],
  ["waiver", "Waive an attendance charge"],
];

export const payrollKeys = {
  all: ["payroll"],
  overview: (month) => ["payroll", "overview", month],
  employee: (id, month) => ["payroll", "employee", id, month],
  staff: ["payroll", "staff"],
  rules: ["payroll", "rules"],
  runs: ["payroll", "runs"],
  slips: (month) => ["payroll", "slips", month || "all"],
  mine: (month) => ["payroll", "mine", month],
  mySlips: ["payroll", "my-slips"],
};
export const invalidatePayroll = (qc) =>
  qc.invalidateQueries({ queryKey: payrollKeys.all });

// The CRM-issued blocking issues, for the review column and filters.
export const blockingIssues = (row) =>
  (row?.issues || []).filter((issue) => issue.blocking);
