import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, date, retryQuery } from "../../../lib/api";
import { fullDayLabel } from "../../../lib/calendar";
import {
  DIVISORS,
  currentMonth,
  invalidatePayroll,
  monthLabel,
  payrollKeys,
  rupees,
  shiftMonth,
} from "../../../lib/payroll";
import { Button, ErrorBox, Loader, Modal, useToast } from "../../common/UI";
import { ReasonDialog } from "./PayrollParts";
// Attendance rules for payroll, in versions from the first of a month
// (update 105). Structured settings only: no formula is ever typed in. A
// version never changes; a new one takes over from its month. Past months
// are refused, and a month already under way needs explicit confirmation.
const LEAVE_TYPES = ["casual", "sick", "emergency", "other"];
const SCOPES = [
  ["all", "Everyone"],
  ["role", "A role"],
  ["department", "A department"],
  ["employee", "One employee"],
];
export function ruleSummary(r) {
  const off = "Off";
  return [
    [
      "Late arrivals",
      r.late.enabled
        ? `${r.late.free_per_month} free a month, then ${rupees(r.late.fine)} each` +
          (r.late.extra_grace_minutes
            ? ` (${r.late.extra_grace_minutes} extra minutes' grace)`
            : "")
        : off,
    ],
    [
      "Approved off",
      r.leave.enabled
        ? `${r.leave.free_per_month} a month ${r.leave.free_paid ? "paid" : "unpaid"}; each extra day ${r.leave.extra_multiplier}× a day's pay` +
          (r.leave.unpaid_deducts ? "; unpaid leave deducted" : "")
        : off,
    ],
    [
      "Unauthorized absence",
      r.absence.enabled
        ? `${r.absence.multiplier}× a day's pay, after review`
        : "Off (absences are reviewed, not deducted)",
    ],
    [
      "Missed checkout",
      r.missed_checkout.enabled
        ? `${rupees(r.missed_checkout.fine)} each`
        : `No fine; serious after ${r.missed_checkout.serious_after}`,
    ],
    [
      "Early departure",
      r.early_departure.enabled
        ? `${r.early_departure.min_minutes}+ minutes early: ${r.early_departure.free_per_month} free, then ${rupees(r.early_departure.fine)}`
        : off,
    ],
    [
      "Daily rate",
      DIVISORS.find(([k]) => k === (r.divisor || ""))?.[1] || "Not chosen",
    ],
    [
      "Employees see",
      r.show_estimate_to_employee
        ? "Attendance and a provisional salary estimate"
        : "Attendance and fixed fines only",
    ],
  ];
}
export default function PayrollRules() {
  const qc = useQueryClient(),
    toast = useToast();
  const [adding, setAdding] = useState(false),
    [withdrawing, setWithdrawing] = useState(null);
  const q = useQuery({
    queryKey: payrollKeys.rules,
    queryFn: ({ signal }) => api("/admin/attendance/payroll/rules", { signal }),
    retry: retryQuery,
  });
  if (q.isLoading) return <Loader variant="cards" rows={3} />;
  if (q.error) return <ErrorBox error={q.error.message} />;
  const versions = q.data.versions;
  return (
    <>
      <section className="panel" aria-labelledby="pay-rules-title">
        <div className="panel-heading">
          <h3 id="pay-rules-title">Attendance rules for payroll</h3>
          <Button onClick={() => setAdding(true)}>New rule version</Button>
        </div>
        {!versions.length && (
          <p className="pay-note" role="status">
            No rules yet, so attendance changes no one's pay. Add a version and
            choose the month it starts from (the year is yours to choose).
          </p>
        )}
        <div className="pay-rule-list">
          {versions.map((v) => (
            <article
              key={v.id}
              className={`pay-rule ${v.withdrawn_at ? "withdrawn" : ""}`}
            >
              <header>
                <div>
                  <strong>From {monthLabel(v.effective_from)}</strong>
                  <small>
                    {v.scope === "all"
                      ? "Everyone"
                      : v.scope === "role"
                        ? `Role: ${v.role}`
                        : v.scope === "department"
                          ? `Department: ${v.department}`
                          : `Employee: ${v.employee}`}{" "}
                    · added by {v.created_by} {date(v.created_at)}
                  </small>
                </div>
                {v.withdrawn_at ? (
                  <span className="pay-chip">Withdrawn</span>
                ) : v.used ? (
                  <span className="pay-chip ok">
                    Used by a finalized payroll
                  </span>
                ) : (
                  <Button variant="secondary" onClick={() => setWithdrawing(v)}>
                    Withdraw
                  </Button>
                )}
              </header>
              <dl>
                {ruleSummary(v.rules).map(([k, val]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{val}</dd>
                  </div>
                ))}
              </dl>
              {v.note && <p className="field-hint">{v.note}</p>}
            </article>
          ))}
        </div>
      </section>
      {adding && (
        <Modal
          title="New attendance rule version"
          onClose={() => setAdding(false)}
          className="pay-wide"
        >
          <RuleForm
            defaults={q.data.defaults}
            onCancel={() => setAdding(false)}
            onSaved={() => {
              invalidatePayroll(qc);
              toast("Rule version saved");
              setAdding(false);
            }}
          />
        </Modal>
      )}
      {withdrawing && (
        <ReasonDialog
          title={`Withdraw the rules from ${monthLabel(withdrawing.effective_from)}`}
          intro="The earlier version applies again from that month."
          confirm="Withdraw"
          onClose={() => setWithdrawing(null)}
          onSubmit={async (body) => {
            await api(
              `/admin/attendance/payroll/rules/${withdrawing.id}/withdraw`,
              { method: "POST", body },
            );
            invalidatePayroll(qc);
            toast("Rule version withdrawn");
            setWithdrawing(null);
          }}
        />
      )}
    </>
  );
}

function RuleForm({ defaults, onSaved, onCancel }) {
  const [rules, setRules] = useState(defaults),
    [scope, setScope] = useState({
      scope: "all",
      role: "agent",
      department_id: "",
      employee_id: "",
    }),
    [from, setFrom] = useState(shiftMonth(currentMonth(), 1)),
    [note, setNote] = useState(""),
    [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const departments = useQuery({
    queryKey: ["departments"],
    queryFn: ({ signal }) => api("/admin/departments", { signal }),
    enabled: scope.scope === "department",
  });
  const staff = useQuery({
    queryKey: payrollKeys.staff,
    queryFn: ({ signal }) => api("/admin/attendance/payroll/staff", { signal }),
    enabled: scope.scope === "employee",
  });
  const started = from === currentMonth();
  const put = (group, key, value) =>
    setRules({ ...rules, [group]: { ...rules[group], [key]: value } });
  const num = (group, key, { step = 1, min = 0, max } = {}) => (
    <input
      type="number"
      step={step}
      min={min}
      max={max}
      value={rules[group][key] ?? ""}
      onChange={(e) =>
        put(group, key, e.target.value === "" ? null : Number(e.target.value))
      }
    />
  );
  const toggle = (group, label) => (
    <label className="pay-check">
      <input
        type="checkbox"
        checked={rules[group].enabled}
        onChange={(e) => put(group, "enabled", e.target.checked)}
      />
      {label}
    </label>
  );
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (started && !confirm)
      return setError(
        `${monthLabel(from)} has already started: tick the confirmation, or start next month.`,
      );
    setBusy(true);
    setError("");
    try {
      await api("/admin/attendance/payroll/rules", {
        method: "POST",
        body: {
          scope: scope.scope,
          ...(scope.scope === "role" ? { role: scope.role } : {}),
          ...(scope.scope === "department"
            ? { department_id: scope.department_id }
            : {}),
          ...(scope.scope === "employee"
            ? { employee_id: scope.employee_id }
            : {}),
          effective_from: from + "-01",
          rules,
          ...(note.trim() ? { note: note.trim() } : {}),
          ...(started ? { confirm_started_month: true } : {}),
        },
      });
      onSaved();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }
  return (
    <form className="pay-form pay-rule-form" onSubmit={submit}>
      <fieldset disabled={busy}>
        <div className="form-grid">
          <label>
            Applies to
            <select
              value={scope.scope}
              onChange={(e) => setScope({ ...scope, scope: e.target.value })}
            >
              {SCOPES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          {scope.scope === "role" && (
            <label>
              Role
              <select
                value={scope.role}
                onChange={(e) => setScope({ ...scope, role: e.target.value })}
              >
                <option value="agent">Agents (Team Leads included)</option>
                <option value="staff">Staff</option>
                <option value="admin">Administrators</option>
              </select>
            </label>
          )}
          {scope.scope === "department" && (
            <label>
              Department
              <select
                required
                value={scope.department_id}
                onChange={(e) =>
                  setScope({ ...scope, department_id: e.target.value })
                }
              >
                <option value="">Choose…</option>
                {(departments.data || []).map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {scope.scope === "employee" && (
            <label>
              Employee
              <select
                required
                value={scope.employee_id}
                onChange={(e) =>
                  setScope({ ...scope, employee_id: e.target.value })
                }
              >
                <option value="">Choose…</option>
                {(staff.data || [])
                  .filter((p) => p.active)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <label>
            Starts from (month)
            <input
              type="month"
              required
              min={currentMonth()}
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                setConfirm(false);
              }}
            />
          </label>
        </div>
        {started && (
          <label className="pay-check pay-warn">
            <input
              type="checkbox"
              checked={confirm}
              onChange={(e) => setConfirm(e.target.checked)}
            />
            {monthLabel(from)} has already started. I confirm attendance since{" "}
            {fullDayLabel(from + "-01")} counts under these rules.
          </label>
        )}

        <h4>Late arrivals</h4>
        {toggle("late", "Deduct for late arrivals")}
        <div className="form-grid">
          <label>
            Free late arrivals a month{" "}
            {num("late", "free_per_month", { max: 31 })}
          </label>
          <label>
            Fine for each further one (Rs){" "}
            {num("late", "fine", { max: 100000 })}
          </label>
          <label>
            Extra grace minutes (on top of the shift's)
            {num("late", "extra_grace_minutes", { max: 240 })}
          </label>
          <label className="pay-check">
            <input
              type="checkbox"
              checked={rules.late.exclude_corrected}
              onChange={(e) =>
                put("late", "exclude_corrected", e.target.checked)
              }
            />
            Don't count days an administrator corrected
          </label>
        </div>

        <h4>Approved off (leave)</h4>
        {toggle("leave", "Apply the monthly leave allowance")}
        <div className="form-grid">
          <label>
            Approved off days a month{" "}
            {num("leave", "free_per_month", { max: 31 })}
          </label>
          <label>
            Each extra day costs (× a day's pay)
            {num("leave", "extra_multiplier", { step: 0.5, max: 5 })}
          </label>
          <label className="pay-check">
            <input
              type="checkbox"
              checked={rules.leave.free_paid}
              onChange={(e) => put("leave", "free_paid", e.target.checked)}
            />
            Allowance days are paid
          </label>
          <label className="pay-check">
            <input
              type="checkbox"
              checked={rules.leave.unpaid_deducts}
              onChange={(e) => put("leave", "unpaid_deducts", e.target.checked)}
            />
            Deduct a day's pay for unpaid leave
          </label>
        </div>
        <fieldset className="pay-types">
          <legend>Leave types counted in the allowance</legend>
          {LEAVE_TYPES.map((t) => (
            <label key={t} className="pay-check">
              <input
                type="checkbox"
                checked={rules.leave.types.includes(t)}
                onChange={(e) =>
                  put(
                    "leave",
                    "types",
                    e.target.checked
                      ? [...rules.leave.types, t]
                      : rules.leave.types.filter((x) => x !== t),
                  )
                }
              />
              {t}
            </label>
          ))}
        </fieldset>

        <h4>Unauthorized absence</h4>
        {toggle(
          "absence",
          "Deduct for absences an administrator marks unauthorized",
        )}
        {rules.absence.enabled && (
          <label>
            Each costs (× a day's pay)
            {num("absence", "multiplier", { step: 0.5, max: 5 })}
          </label>
        )}

        <h4>Missed checkout</h4>
        {toggle("missed_checkout", "Fine missed checkouts")}
        <div className="form-grid">
          {rules.missed_checkout.enabled && (
            <label>
              Fine each (Rs) {num("missed_checkout", "fine", { max: 100000 })}
            </label>
          )}
          <label>
            Serious violation after (a month)
            {num("missed_checkout", "serious_after", { min: 1, max: 31 })}
          </label>
        </div>

        <h4>Early departure</h4>
        {toggle("early_departure", "Fine early departures")}
        {rules.early_departure.enabled && (
          <div className="form-grid">
            <label>
              Minutes early that count
              {num("early_departure", "min_minutes", { min: 1, max: 480 })}
            </label>
            <label>
              Free a month{" "}
              {num("early_departure", "free_per_month", { max: 31 })}
            </label>
            <label>
              Fine each (Rs) {num("early_departure", "fine", { max: 100000 })}
            </label>
          </div>
        )}

        <h4>Pay calculation</h4>
        <div className="form-grid">
          <label>
            Daily rate (part months, leave and absence)
            <select
              value={rules.divisor || ""}
              onChange={(e) =>
                setRules({ ...rules, divisor: e.target.value || null })
              }
            >
              {DIVISORS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <label>
            Rounding
            <select
              value={rules.rounding}
              onChange={(e) => setRules({ ...rules, rounding: e.target.value })}
            >
              <option value="paisa">To the paisa (2 decimals)</option>
              <option value="rupee">To the rupee</option>
            </select>
          </label>
          <label className="pay-check span-2">
            <input
              type="checkbox"
              checked={rules.show_estimate_to_employee}
              onChange={(e) =>
                setRules({
                  ...rules,
                  show_estimate_to_employee: e.target.checked,
                })
              }
            />
            Show employees a provisional salary estimate
          </label>
          <label className="span-2">
            Note (optional)
            <input
              maxLength={300}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
        </div>
      </fieldset>
      <ErrorBox error={error} />
      <footer className="review-buttons">
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={busy}>
          {busy ? "Saving…" : "Save rule version"}
        </Button>
      </footer>
    </form>
  );
}
