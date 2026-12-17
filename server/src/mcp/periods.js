// Report periods for the Claude connector: whole Pakistan days (UTC+5 all
// year, no daylight saving), as the CRM's reports count them. A period runs
// from the start of its first day to the end of its last (the database
// takes the end as exclusive: the next day's 00:00 PKT).
import { z } from "zod";

const DAY = 86400000;
export const PK_TIMEZONE = "Asia/Karachi (PKT, UTC+05:00)";
export const addDays = (day, n) =>
  new Date(Date.parse(day + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
export const pkToday = (ms = Date.now()) =>
  new Date(ms + 5 * 3600000).toISOString().slice(0, 10);
// "2026-12-16T09:30:00Z" as "2026-12-16 14:30 PKT".
export const pkTime = (value) => {
  const ms = Date.parse(value ?? "");
  if (Number.isNaN(ms)) return null;
  return (
    new Date(ms + 5 * 3600000).toISOString().slice(0, 16).replace("T", " ") +
    " PKT"
  );
};
export const pkStart = (day) => day + "T00:00:00+05:00";

export const PERIODS = [
  "today",
  "yesterday",
  "this_week",
  "last_week",
  "this_month",
  "last_month",
  "last_7_days",
  "last_30_days",
  "last_90_days",
  "this_year",
];
const date = z.iso.date();
// The period fields every report tool takes.
export const periodFields = (fallback = "this_month") => ({
  period: z
    .enum(PERIODS)
    .optional()
    .describe(
      `A named period in Pakistan time; weeks start on Monday. Default ${fallback}. Ignored when from and to are given.`,
    ),
  from: date
    .optional()
    .describe("First day (YYYY-MM-DD, Pakistan time). Give with to."),
  to: date
    .optional()
    .describe(
      "Last day, included (YYYY-MM-DD, Pakistan time). Give with from.",
    ),
});

const LABELS = {
  today: "Today",
  yesterday: "Yesterday",
  this_week: "This week (Monday to today)",
  last_week: "Last week (Monday to Sunday)",
  this_month: "This month so far",
  last_month: "Last month",
  last_7_days: "Last 7 days, today included",
  last_30_days: "Last 30 days, today included",
  last_90_days: "Last 90 days, today included",
  this_year: "This year so far",
  custom: "Chosen dates",
};

export class PeriodError extends Error {}

function named(period, today) {
  const monday = addDays(
    today,
    -((new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7),
  );
  const month = today.slice(0, 8) + "01";
  switch (period) {
    case "today":
      return [today, today];
    case "yesterday":
      return [addDays(today, -1), addDays(today, -1)];
    case "this_week":
      return [monday, today];
    case "last_week":
      return [addDays(monday, -7), addDays(monday, -1)];
    case "this_month":
      return [month, today];
    case "last_month": {
      const end = addDays(month, -1);
      return [end.slice(0, 8) + "01", end];
    }
    case "last_7_days":
      return [addDays(today, -6), today];
    case "last_30_days":
      return [addDays(today, -29), today];
    case "last_90_days":
      return [addDays(today, -89), today];
    case "this_year":
      return [today.slice(0, 4) + "-01-01", today];
    default:
      throw new PeriodError("Choose a period");
  }
}

// { from, to, days, label, from_ts, to_ts, previous } for the arguments,
// at most maxDays long.
export function resolvePeriod(
  args,
  { maxDays = 366, fallback = "this_month", now = Date.now() } = {},
) {
  const today = pkToday(now);
  let from, to, key;
  if (args.from || args.to) {
    if (!args.from || !args.to)
      throw new PeriodError(
        "Give both from and to (YYYY-MM-DD), or a named period.",
      );
    [from, to, key] = [args.from, args.to, "custom"];
  } else {
    key = args.period || fallback;
    [from, to] = named(key, today);
  }
  if (from > to)
    throw new PeriodError("The period must start on or before its last day.");
  const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
  if (days > maxDays)
    throw new PeriodError(
      `Choose at most ${maxDays} days for this report (asked for ${days}).`,
    );
  if (from < "2020-01-01" || to > addDays(today, 366))
    throw new PeriodError("Choose dates between 2020 and a year from today.");
  return {
    from,
    to,
    days,
    label: LABELS[key],
    timezone: PK_TIMEZONE,
    still_running: to >= today,
    from_ts: pkStart(from),
    to_ts: pkStart(addDays(to, 1)),
    previous: { from: addDays(from, -days), to: addDays(from, -1) },
  };
}

// The period as a report states it (no internal timestamps).
export const periodShown = (p) => ({
  from: p.from,
  to: p.to,
  days: p.days,
  label: p.label,
  timezone: p.timezone,
  ...(p.still_running
    ? { note: "Includes today: numbers can still change." }
    : {}),
});
