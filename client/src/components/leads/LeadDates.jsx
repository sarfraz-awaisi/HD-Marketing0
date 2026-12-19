import { useState } from "react";
import { dateLabel, todayPk } from "../../lib/calendar";
// All leads' date filter (update 108): one Pakistan day or several, kept in
// the address as from and to, both days included. Administrators filter by
// the day a lead was added, agents by the day it was assigned to them.
const firstDay = "2020-01-01";
const realDay = (day) => {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(day || "")
    ? Date.parse(day + "T00:00:00Z")
    : NaN;
  return !Number.isNaN(ms) &&
    day >= firstDay &&
    new Date(ms).toISOString().startsWith(day)
    ? day
    : "";
};
// The days in the address; anything else there is ignored.
export function leadDays({ from, to }) {
  const a = realDay(from),
    b = realDay(to);
  return a && b && a > b ? { from: b, to: a } : { from: a, to: b };
}
export const leadDaysQuery = (f) =>
  Object.fromEntries(Object.entries(leadDays(f)).filter(([, day]) => day));
export function leadDaysText(f) {
  const { from, to } = leadDays(f);
  if (from && to)
    return from === to
      ? dateLabel(from)
      : `${dateLabel(from)} to ${dateLabel(to)}`;
  return from ? `from ${dateLabel(from)}` : to ? `up to ${dateLabel(to)}` : "";
}
// A year being typed passes through 0002, 0020 and 0202: the list waits for
// a real day.
function DayInput({ label, value, onPick }) {
  const [draft, setDraft] = useState(value),
    [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    setDraft(value);
  }
  return (
    <input
      type="date"
      aria-label={label}
      min={firstDay}
      max={todayPk()}
      value={draft}
      onChange={(event) => {
        const day = event.target.value;
        setDraft(day);
        if (!day || realDay(day)) onPick(day);
      }}
    />
  );
}
// Choosing one day shows that day; changing the other end makes it several.
export default function LeadDates({ label, value, onChange }) {
  const { from, to } = leadDays(value);
  return (
    <span className="lead-dates" role="group" aria-label={label}>
      <span aria-hidden="true">{label}</span>
      <DayInput
        label={`${label}, first day`}
        value={from}
        onPick={(day) =>
          onChange(
            day
              ? { from: day, to: to && to > day ? to : day }
              : { from: null, to: null },
          )
        }
      />
      <span aria-hidden="true">to</span>
      <DayInput
        label={`${label}, last day`}
        value={to}
        onPick={(day) =>
          onChange(
            day
              ? { from: from && from < day ? from : day, to: day }
              : { from: from || null, to: from || null },
          )
        }
      />
    </span>
  );
}
