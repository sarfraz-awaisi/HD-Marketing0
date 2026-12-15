import { useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import {
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  FileText,
  Scale,
  Users,
} from "lucide-react";
import { currentMonth, monthLabel, shiftMonth } from "../../../lib/payroll";
import PayrollMonth from "./PayrollMonth";
import PayrollSalaries from "./PayrollSalaries";
import PayrollRules from "./PayrollRules";
import PayrollSlips from "./PayrollSlips";
import PayrollEmployee from "./PayrollEmployee";
import "../../../styles/payroll.css";
// Attendance Management → Salary & payroll (update 105), administrators
// only. ?tab=payroll&view=<month|salaries|rules|slips>&month=YYYY-MM, and
// &employee=<id> opens one employee's salary file for that month.
export const payrollViews = [
  ["month", "Monthly payroll"],
  ["salaries", "Employee salaries"],
  ["rules", "Attendance rules"],
  ["slips", "Salary slips & history"],
];
const VIEW_ICONS = {
  month: CalendarRange,
  salaries: Users,
  rules: Scale,
  slips: FileText,
};
// Browsers without a month picker (Safari on a Mac) show the input as plain
// text, so the month is also written out there; elsewhere it would repeat.
const monthPicker = (() => {
  if (typeof document === "undefined") return true;
  const input = document.createElement("input");
  input.setAttribute("type", "month");
  return input.type === "month";
})();
export default function PayrollManagement() {
  const [params, setParams] = useSearchParams();
  const view = payrollViews.some(([key]) => key === params.get("view"))
    ? params.get("view")
    : "month";
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(params.get("month") || "")
    ? params.get("month")
    : currentMonth();
  const employee = params.get("employee");
  const set = useCallback(
    (next) => {
      const merged = { tab: "payroll", view, month, employee, ...next };
      setParams(
        Object.fromEntries(Object.entries(merged).filter(([, value]) => value)),
      );
    },
    [setParams, view, month, employee],
  );
  const open = useCallback((id) => set({ employee: id }), [set]);
  const future = month > currentMonth();
  return (
    <div className="payroll">
      <header className="pay-head">
        <div className="pay-head__text">
          <p className="pay-eyebrow">Attendance management</p>
          <h2>Salary &amp; payroll</h2>
          <p className="field-hint">
            Pay from attendance, salaries and the rules in force each month.
            Every figure is calculated by the CRM and explained line by line.
          </p>
        </div>
        {view !== "rules" && (
          <div className="pay-month" role="group" aria-label="Payroll month">
            <button
              type="button"
              aria-label="Previous month"
              onClick={() => set({ month: shiftMonth(month, -1) })}
            >
              <ChevronLeft size={18} />
            </button>
            <label>
              <span className="visually-hidden">Month</span>
              <input
                type="month"
                value={month}
                max={shiftMonth(currentMonth(), 12)}
                onChange={(e) =>
                  e.target.value && set({ month: e.target.value })
                }
              />
            </label>
            {!monthPicker && <strong>{monthLabel(month)}</strong>}
            <button
              type="button"
              aria-label="Next month"
              onClick={() => set({ month: shiftMonth(month, 1) })}
            >
              <ChevronRight size={18} />
            </button>
          </div>
        )}
      </header>
      <div className="pay-views" role="tablist" aria-label="Payroll sections">
        {payrollViews.map(([key, label]) => {
          const Icon = VIEW_ICONS[key];
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={view === key}
              className={view === key ? "active" : ""}
              onClick={() => set({ view: key, employee: null })}
            >
              <Icon size={16} aria-hidden="true" />
              {label}
            </button>
          );
        })}
      </div>
      {future && view === "month" && (
        <p className="pay-note" role="status">
          {monthLabel(month)} has not started: figures are a forecast from the
          salaries and rules entered so far.
        </p>
      )}
      {view === "month" && <PayrollMonth month={month} openEmployee={open} />}
      {view === "salaries" && <PayrollSalaries openEmployee={open} />}
      {view === "rules" && <PayrollRules />}
      {view === "slips" && <PayrollSlips month={month} />}
      {employee && (
        <PayrollEmployee
          id={employee}
          month={month}
          onClose={() => set({ employee: null })}
        />
      )}
    </div>
  );
}
