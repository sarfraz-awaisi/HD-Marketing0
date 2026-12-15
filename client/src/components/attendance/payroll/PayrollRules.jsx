import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Calculator,
  CalendarDays,
  CalendarRange,
  Clock,
  DoorOpen,
  NotebookPen,
  Plus,
  Scale,
  UserX,
} from "lucide-react";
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
import {
  Field,
  FormSection,
  ReasonDialog,
  RuleState,
  SheetFooter,
  Switch,
} from "./PayrollParts";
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
const ROLES = [
  ["agent", "Agents (Team Leads included)"],
  ["staff", "Staff"],
  ["admin", "Administrators"],
];
// A setting not filled in yet shows as a dash, never "null".
const shown = (value) => (value === null || value === undefined ? "—" : value);
const times = (value) =>
  value === null || value === undefined ? "— ×" : `${value}×`;
export function ruleSummary(r) {
  const off = "Off";
  return [
    [
      "Late arrivals",
      r.late.enabled
        ? `${shown(r.late.free_per_month)} free a month, then ${rupees(r.late.fine)} each` +
          (r.late.extra_grace_minutes
            ? ` (${r.late.extra_grace_minutes} extra minutes' grace)`
            : "")
        : off,
    ],
    [
      "Approved off",
      r.leave.enabled
        ? `${shown(r.leave.free_per_month)} a month ${r.leave.free_paid ? "paid" : "unpaid"}; each extra day ${times(r.leave.extra_multiplier)} a day's pay` +
          (r.leave.unpaid_deducts ? "; unpaid leave deducted" : "")
        : off,
    ],
    [
      "Unauthorized absence",
      r.absence.enabled
        ? `${times(r.absence.multiplier)} a day's pay, after review`
        : "Off (absences are reviewed, not deducted)",
    ],
    [
      "Missed checkout",
      r.missed_checkout.enabled
        ? `${rupees(r.missed_checkout.fine)} each`
        : `No fine; serious after ${shown(r.missed_checkout.serious_after)}`,
    ],
    [
      "Early departure",
      r.early_departure.enabled
        ? `${shown(r.early_departure.min_minutes)}+ minutes early: ${shown(r.early_departure.free_per_month)} free, then ${rupees(r.early_departure.fine)}`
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
// Rule names whose value is a deduction while switched on.
const DEDUCTING = {
  "Late arrivals": (r) => r.late.enabled,
  "Approved off": (r) => r.leave.enabled,
  "Unauthorized absence": (r) => r.absence.enabled,
  "Missed checkout": (r) => r.missed_checkout.enabled,
  "Early departure": (r) => r.early_departure.enabled,
};
function scopeLabel(v) {
  return v.scope === "all"
    ? "Everyone"
    : v.scope === "role"
      ? `Role: ${v.role}`
      : v.scope === "department"
        ? `Department: ${v.department}`
        : `Employee: ${v.employee}`;
}
function RuleSummaryList({ rules, compact = false }) {
  return (
    <dl className={`pay-summary${compact ? " compact" : ""}`}>
      {ruleSummary(rules).map(([k, val]) => (
        <div key={k} className={DEDUCTING[k]?.(rules) ? "deducts" : ""}>
          <dt>{k}</dt>
          <dd>{val}</dd>
        </div>
      ))}
    </dl>
  );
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
  const thisMonth = currentMonth();
  return (
    <>
      <section className="panel pay-panel" aria-labelledby="pay-rules-title">
        <div className="pay-panel__head">
          <div>
            <h3 id="pay-rules-title">Attendance rules for payroll</h3>
            <p className="pay-panel__lead">
              Each version applies from the first day of its month until a newer
              one takes over. Versions are never edited: add a new one to change
              the rules.
            </p>
          </div>
          <Button onClick={() => setAdding(true)}>
            <Plus size={16} aria-hidden="true" />
            New rule version
          </Button>
        </div>
        {!versions.length && (
          <div className="pay-empty" role="status">
            <span className="pay-empty__icon" aria-hidden="true">
              <Scale size={22} strokeWidth={1.8} />
            </span>
            <p>
              No rules yet, so attendance changes no one's pay. Add a version
              and choose the month it starts from (the year is yours to choose).
            </p>
          </div>
        )}
        <div className="pay-rule-list">
          {versions.map((v) => {
            const upcoming =
              !v.withdrawn_at && v.effective_from.slice(0, 7) > thisMonth;
            return (
              <article
                key={v.id}
                className={`pay-rule ${v.withdrawn_at ? "withdrawn" : ""}`}
              >
                <header>
                  <div className="pay-rule__title">
                    <strong>From {monthLabel(v.effective_from)}</strong>
                    <span className="pay-rule__chips">
                      <span className="pay-chip">{scopeLabel(v)}</span>
                      {upcoming && (
                        <span className="pay-chip provisional">Upcoming</span>
                      )}
                      {v.withdrawn_at && (
                        <span className="pay-chip">Withdrawn</span>
                      )}
                      {!v.withdrawn_at && v.used && (
                        <span className="pay-chip ok">
                          Used by a finalized payroll
                        </span>
                      )}
                    </span>
                  </div>
                  {!v.withdrawn_at && !v.used && (
                    <Button
                      variant="secondary"
                      className="pay-btn-sm"
                      onClick={() => setWithdrawing(v)}
                    >
                      Withdraw
                    </Button>
                  )}
                </header>
                <RuleSummaryList rules={v.rules} />
                <footer className="pay-rule__meta">
                  {v.note && <p className="pay-rule__note">{v.note}</p>}
                  <small>
                    Added by {v.created_by} · {date(v.created_at)}
                  </small>
                </footer>
              </article>
            );
          })}
        </div>
      </section>
      {adding && (
        <Modal
          title="New attendance rule version"
          subtitle="Decides how late arrivals, leave, absences and checkouts affect pay from the month you choose. Earlier months keep their own rules."
          onClose={() => setAdding(false)}
          className="pay-sheet pay-sheet--xl"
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
  // A number setting; "required" only where the CRM refuses an empty value
  // while that rule is on.
  const num = (group, key, { step = 1, min = 0, max, required } = {}) => (
    <input
      type="number"
      inputMode={step < 1 ? "decimal" : "numeric"}
      step={step}
      min={min}
      max={max}
      required={required}
      placeholder={required ? "Required" : undefined}
      value={rules[group][key] ?? ""}
      onChange={(e) =>
        put(group, key, e.target.value === "" ? null : Number(e.target.value))
      }
    />
  );
  const on = (group, label, description) => (
    <Switch
      checked={rules[group].enabled}
      onChange={(value) => put(group, "enabled", value)}
      label={label}
      description={description}
      className="pay-switch--main"
    />
  );
  const option = (group, key, label, description) => (
    <Switch
      checked={rules[group][key]}
      onChange={(value) => put(group, key, value)}
      label={label}
      description={description}
    />
  );
  const scopeName =
    scope.scope === "all"
      ? "Everyone"
      : scope.scope === "role"
        ? ROLES.find(([k]) => k === scope.role)?.[1]
        : scope.scope === "department"
          ? (departments.data || []).find((d) => d.id === scope.department_id)
              ?.name || "A department (choose one)"
          : (staff.data || []).find((p) => p.id === scope.employee_id)?.name ||
            "One employee (choose one)";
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
      <div className="pay-sheet-body pay-rule-layout">
        <fieldset disabled={busy} className="pay-rule-main">
          <FormSection
            icon={CalendarRange}
            title="Who and when"
            description="Who this version covers and the first month it applies to."
          >
            <div className="pay-grid">
              <Field label="Applies to">
                <select
                  value={scope.scope}
                  onChange={(e) =>
                    setScope({ ...scope, scope: e.target.value })
                  }
                >
                  {SCOPES.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>
              </Field>
              {scope.scope === "role" && (
                <Field label="Role">
                  <select
                    value={scope.role}
                    onChange={(e) =>
                      setScope({ ...scope, role: e.target.value })
                    }
                  >
                    {ROLES.map(([k, l]) => (
                      <option key={k} value={k}>
                        {l}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              {scope.scope === "department" && (
                <Field label="Department">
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
                </Field>
              )}
              {scope.scope === "employee" && (
                <Field label="Employee">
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
                </Field>
              )}
              <Field
                label="Starts from (month)"
                hint="Always from the 1st of the month."
              >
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
              </Field>
            </div>
            {started && (
              <label className="pay-confirm">
                <input
                  type="checkbox"
                  checked={confirm}
                  onChange={(e) => setConfirm(e.target.checked)}
                />
                <span>
                  <strong>{monthLabel(from)} has already started.</strong> I
                  confirm attendance since {fullDayLabel(from + "-01")} counts
                  under these rules.
                </span>
              </label>
            )}
          </FormSection>

          <FormSection
            icon={Clock}
            title="Late arrivals"
            description="Check-ins after the shift's grace time count as late."
            status={<RuleState on={rules.late.enabled} />}
            off={!rules.late.enabled}
          >
            {on(
              "late",
              "Deduct for late arrivals",
              "Late arrivals beyond the free allowance are fined. When off, they are only counted.",
            )}
            <div className="pay-grid">
              <Field label="Free late arrivals a month">
                {num("late", "free_per_month", { max: 31 })}
              </Field>
              <Field
                label={
                  <>
                    Fine for each further one
                    <span className="visually-hidden"> (Rs)</span>
                  </>
                }
                prefix="Rs"
              >
                {num("late", "fine", {
                  max: 100000,
                  required: rules.late.enabled,
                })}
              </Field>
              <Field
                label="Extra grace minutes"
                suffix="min"
                hint="On top of the shift's own grace time."
              >
                {num("late", "extra_grace_minutes", { max: 240 })}
              </Field>
            </div>
            {option(
              "late",
              "exclude_corrected",
              "Don't count days an administrator corrected",
              "A check-in fixed by a correction is never counted as late.",
            )}
          </FormSection>

          <FormSection
            icon={CalendarDays}
            title="Approved off (leave)"
            description="Approved leave inside the monthly allowance, and what each extra day costs."
            status={<RuleState on={rules.leave.enabled} />}
            off={!rules.leave.enabled}
          >
            {on(
              "leave",
              "Apply the monthly leave allowance",
              "When off, approved leave is recorded but never deducted.",
            )}
            <div className="pay-grid">
              <Field label="Approved off days a month" suffix="days">
                {num("leave", "free_per_month", { max: 31 })}
              </Field>
              <Field
                label="Each extra day costs (× a day's pay)"
                suffix="× day's pay"
              >
                {num("leave", "extra_multiplier", {
                  step: 0.5,
                  max: 5,
                  required: rules.leave.enabled,
                })}
              </Field>
            </div>
            <div className="pay-options">
              {option(
                "leave",
                "free_paid",
                "Allowance days are paid",
                "When off, days inside the allowance also cost a day's pay.",
              )}
              {option(
                "leave",
                "unpaid_deducts",
                "Deduct a day's pay for unpaid leave",
                "Approved unpaid leave costs one day's pay.",
              )}
            </div>
            <fieldset className="pay-types">
              <legend>Leave types counted in the allowance</legend>
              <div className="pay-types__list">
                {LEAVE_TYPES.map((t) => (
                  <label key={t} className="pay-tick">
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
                    <span>{t}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          </FormSection>

          <FormSection
            icon={UserX}
            title="Unauthorized absence"
            description="Days with no check-in and no approved leave. Each one is reviewed first."
            status={<RuleState on={rules.absence.enabled} />}
            off={!rules.absence.enabled}
          >
            {on(
              "absence",
              "Deduct for absences an administrator marks unauthorized",
              "Only absences marked unauthorized in the review are deducted.",
            )}
            {rules.absence.enabled ? (
              <div className="pay-grid">
                <Field label="Each costs (× a day's pay)" suffix="× day's pay">
                  {num("absence", "multiplier", {
                    step: 0.5,
                    max: 5,
                    required: true,
                  })}
                </Field>
              </div>
            ) : (
              <p className="pay-off-note">
                Off: absences are listed for review but never deducted.
              </p>
            )}
          </FormSection>

          <FormSection
            icon={DoorOpen}
            title="Check-in and check-out"
            description="Missed checkouts and leaving before the shift ends."
            status={
              <RuleState
                on={
                  rules.missed_checkout.enabled || rules.early_departure.enabled
                }
                label={
                  rules.missed_checkout.enabled && rules.early_departure.enabled
                    ? "Both on"
                    : rules.missed_checkout.enabled ||
                        rules.early_departure.enabled
                      ? "1 of 2 on"
                      : "Off"
                }
              />
            }
            off={
              !rules.missed_checkout.enabled && !rules.early_departure.enabled
            }
          >
            <div className="pay-subsection">
              <h4>Missed checkout</h4>
              {on(
                "missed_checkout",
                "Fine missed checkouts",
                "Each day with a check-in but no checkout is fined.",
              )}
              <div className="pay-grid">
                {rules.missed_checkout.enabled && (
                  <Field
                    label={
                      <>
                        Fine each
                        <span className="visually-hidden"> (Rs)</span>
                      </>
                    }
                    prefix="Rs"
                  >
                    {num("missed_checkout", "fine", {
                      max: 100000,
                      required: true,
                    })}
                  </Field>
                )}
                <Field
                  label={
                    <>
                      Serious violation after
                      <span className="visually-hidden"> (a month)</span>
                    </>
                  }
                  suffix="/ month"
                  hint="More missed checkouts than this in a month is flagged as serious, fine or no fine."
                >
                  {num("missed_checkout", "serious_after", {
                    min: 1,
                    max: 31,
                  })}
                </Field>
              </div>
            </div>
            <div className="pay-subsection">
              <h4>Early departure</h4>
              {on(
                "early_departure",
                "Fine early departures",
                "Leaving well before the shift ends is fined after a free allowance.",
              )}
              {rules.early_departure.enabled ? (
                <div className="pay-grid">
                  <Field label="Minutes early that count" suffix="min">
                    {num("early_departure", "min_minutes", {
                      min: 1,
                      max: 480,
                    })}
                  </Field>
                  <Field label="Free early departures a month">
                    {num("early_departure", "free_per_month", { max: 31 })}
                  </Field>
                  <Field
                    label={
                      <>
                        Fine each
                        <span className="visually-hidden"> (Rs)</span>
                      </>
                    }
                    prefix="Rs"
                  >
                    {num("early_departure", "fine", {
                      max: 100000,
                      required: true,
                    })}
                  </Field>
                </div>
              ) : (
                <p className="pay-off-note">
                  Off: early departures are shown in attendance only.
                </p>
              )}
            </div>
          </FormSection>

          <FormSection
            icon={Calculator}
            title="Pay calculation"
            description="How a day's pay is worked out, rounding, and what employees see."
          >
            <div className="pay-grid">
              <Field
                label="Daily rate"
                hint="Used for part months, leave and absence deductions."
              >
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
              </Field>
              <Field label="Rounding">
                <select
                  value={rules.rounding}
                  onChange={(e) =>
                    setRules({ ...rules, rounding: e.target.value })
                  }
                >
                  <option value="paisa">To the paisa (2 decimals)</option>
                  <option value="rupee">To the rupee</option>
                </select>
              </Field>
            </div>
            {!rules.divisor && (
              <p className="pay-callout" role="note">
                No daily rate chosen: part-month salaries and day-based
                deductions wait in payroll as “needs daily rate” until one is
                set.
              </p>
            )}
            <Switch
              checked={rules.show_estimate_to_employee}
              onChange={(value) =>
                setRules({ ...rules, show_estimate_to_employee: value })
              }
              label="Show employees a provisional salary estimate"
              description="When off, employees see their attendance and fixed fines only."
            />
          </FormSection>

          <FormSection
            icon={NotebookPen}
            title="Note"
            description="Optional. Shown with this version in the rules list."
          >
            <Field label="Note (optional)" className="pay-field--wide">
              <textarea
                rows={2}
                maxLength={300}
                placeholder="e.g. Agreed with management on 1 December"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </Field>
          </FormSection>
        </fieldset>
        <aside className="pay-rule-aside" aria-label="This version at a glance">
          <div className="pay-glance">
            <p className="pay-eyebrow">At a glance</p>
            <p className="pay-glance__title">
              {scopeName}
              <span>from {monthLabel(from || currentMonth())}</span>
            </p>
            <RuleSummaryList rules={rules} compact />
          </div>
        </aside>
      </div>
      <SheetFooter
        error={error}
        busy={busy}
        onCancel={onCancel}
        submit="Save rule version"
        note={
          from
            ? `Takes effect on ${fullDayLabel(from + "-01")}${started ? " (already started)" : ""}.`
            : null
        }
      />
    </form>
  );
}
