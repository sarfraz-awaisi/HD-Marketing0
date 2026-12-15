import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, date, retryQuery } from "../../../lib/api";
import {
  ADJUSTMENT_KINDS,
  currentMonth,
  invalidatePayroll,
  monthLabel,
  payrollKeys,
  rupees,
} from "../../../lib/payroll";
import { fullDayLabel } from "../../../lib/calendar";
import { Button, ErrorBox, Loader, Modal, useToast } from "../../common/UI";
import {
  Field,
  IssueList,
  ItemsTable,
  Money,
  Provisional,
  ReasonDialog,
} from "./PayrollParts";
import SalaryForm from "./SalaryForm";
// One employee's salary file for a month: the calculation with every item
// explained, absence reviews and waivers, salary history, items every month
// and one-time items, amendments after finalizing, and payroll history.
const ATTENDANCE_RULES = [
  "late",
  "leave",
  "absence",
  "missed_checkout",
  "early_departure",
];
const blank = (month) => ({
  kind: "bonus",
  amount: "",
  reason: "",
  reference: "",
  month,
});
export default function PayrollEmployee({ id, month, onClose }) {
  const qc = useQueryClient(),
    toast = useToast();
  const [dialog, setDialog] = useState(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [item, setItem] = useState(blank(month)),
    [recurring, setRecurring] = useState({
      kind: "allowance",
      label: "",
      amount: "",
      start_month: month,
      end_month: "",
    });
  const q = useQuery({
    queryKey: payrollKeys.employee(id, month),
    queryFn: ({ signal }) =>
      api(`/admin/attendance/payroll/employees/${id}?month=${month}`, {
        signal,
      }),
    retry: retryQuery,
  });
  const overview = useQuery({
    queryKey: payrollKeys.overview(month),
    queryFn: ({ signal }) =>
      api(`/admin/attendance/payroll/overview?month=${month}`, { signal }),
    retry: retryQuery,
  });
  const run = overview.data?.run;
  const closed = ["finalized", "locked"].includes(run?.status);
  async function post(path, body, message) {
    setBusy(true);
    setError("");
    try {
      const result = await api(path, { method: "POST", body });
      invalidatePayroll(qc);
      toast(message);
      setDialog(null);
      return result;
    } catch (e) {
      setError(e.message);
      throw e;
    } finally {
      setBusy(false);
    }
  }
  const base = `/admin/attendance/payroll/employees/${id}`;
  const calc = q.data?.calc;
  const name = calc?.employee?.name || "Employee";
  function addItem(event) {
    event.preventDefault();
    if (busy) return;
    post(
      `${base}/adjustments`,
      {
        month,
        kind: item.kind,
        amount: item.amount,
        reason: item.reason,
        ...(item.reference.trim() ? { reference: item.reference.trim() } : {}),
      },
      closed
        ? "Added: amend the payroll to issue a new slip"
        : "Added to this month",
    )
      .then(() => setItem(blank(month)))
      .catch(() => {});
  }
  function addRecurring(event) {
    event.preventDefault();
    if (busy) return;
    post(
      `${base}/recurring`,
      {
        kind: recurring.kind,
        label: recurring.label,
        amount: recurring.amount,
        start_month: recurring.start_month,
        ...(recurring.end_month ? { end_month: recurring.end_month } : {}),
      },
      "Added to every month",
    )
      .then(() =>
        setRecurring({ ...recurring, label: "", amount: "", end_month: "" }),
      )
      .catch(() => {});
  }
  const itemActions = (row) => {
    if (closed || !ATTENDANCE_RULES.includes(row.rule)) return null;
    if (row.rule === "absence" && row.status !== "waived")
      return (
        <span className="pay-row-actions">
          <Button
            variant="secondary"
            onClick={() =>
              setDialog({ kind: "absence", day: row.day, decision: "excused" })
            }
          >
            Excuse
          </Button>
          <Button
            variant="secondary"
            onClick={() =>
              setDialog({
                kind: "absence",
                day: row.day,
                decision: "unauthorized",
              })
            }
          >
            Unauthorized
          </Button>
        </span>
      );
    if (["charged", "needs_divisor"].includes(row.status))
      return (
        <Button
          variant="secondary"
          onClick={() =>
            setDialog({ kind: "waive", rule: row.rule, day: row.day })
          }
        >
          Waive
        </Button>
      );
    return null;
  };
  return (
    <Modal
      title={`${name} · ${monthLabel(month)}`}
      subtitle="Salary file: every amount this month and why, with salary history and payroll changes."
      onClose={() => !busy && onClose()}
      className="pay-sheet pay-sheet--lg"
    >
      <div className="pay-sheet-body">
        {q.isLoading && <Loader variant="detail" />}
        {q.error && <ErrorBox error={q.error.message} />}
        {calc && (
          <div className="pay-file">
            <section className="pay-totals" aria-label="Totals">
              <div>
                <span>Gross</span>
                <Money value={calc.totals.gross} />
              </div>
              <div>
                <span>Deductions</span>
                <Money value={calc.totals.deductions} />
              </div>
              <div className="net">
                <span>
                  Net pay <Provisional show={month >= currentMonth()} />
                </span>
                <Money value={calc.totals.net} strong />
              </div>
            </section>
            <p className="pay-file__facts">
              {calc.policy
                ? `Attendance rules from ${fullDayLabel(calc.policy.effective_from)} (${calc.policy.scope === "all" ? "everyone" : calc.policy.scope}).`
                : "No attendance rules apply to this month: no attendance deductions."}{" "}
              {calc.attendance.employed} of {calc.attendance.days} days employed
              · {calc.attendance.present} present · {calc.attendance.holidays}{" "}
              holidays · {calc.attendance.days_off} days off
            </p>
            <IssueList issues={calc.issues} />
            <ErrorBox error={error} />
            {closed && (
              <div className="pay-note">
                <span>
                  {monthLabel(month)} is {run.status}. Changes become an
                  amendment with a new slip version.
                </span>
                <Button
                  disabled={busy}
                  onClick={() => setDialog({ kind: "amend" })}
                >
                  Amend {name}'s slip
                </Button>
              </div>
            )}
            <div className="pay-file__head">
              <h3>This month, item by item</h3>
            </div>
            <ItemsTable items={calc.items} actions={itemActions} />

            <div className="pay-file__head">
              <h3>Salary</h3>
              <Button
                variant="secondary"
                className="pay-btn-sm"
                onClick={() => setDialog({ kind: "salary" })}
              >
                Set or change salary
              </Button>
            </div>
            <ul className="pay-history-list">
              {q.data.contracts.map((k) => (
                <li key={k.id} className={k.withdrawn_at ? "withdrawn" : ""}>
                  <span>
                    From {fullDayLabel(k.effective_from)}:{" "}
                    <strong>{rupees(k.base_salary)}</strong> a month ·{" "}
                    {k.salary_type}
                    {!k.payroll_included && " · not on payroll"}
                    {k.remarks && <small>{k.remarks}</small>}
                    {k.withdrawn_at && (
                      <small>Withdrawn {date(k.withdrawn_at)}</small>
                    )}
                  </span>
                  {!k.withdrawn_at && (
                    <Button
                      variant="secondary"
                      className="pay-btn-sm"
                      onClick={() => setDialog({ kind: "withdraw", id: k.id })}
                    >
                      Withdraw
                    </Button>
                  )}
                </li>
              ))}
              {!q.data.contracts.length && (
                <li className="pay-history-empty">No salary entered yet.</li>
              )}
            </ul>

            <div className="pay-file__head">
              <h3>Every month</h3>
              <small>Allowances and deductions repeated each month</small>
            </div>
            <ul className="pay-history-list">
              {q.data.recurring.map((r) => (
                <li key={r.id}>
                  <span>
                    {r.kind === "allowance" ? "Allowance" : "Deduction"}:{" "}
                    <strong>{r.label}</strong> {rupees(r.amount)} · from{" "}
                    {monthLabel(r.start_month)}
                    {r.end_month ? ` to ${monthLabel(r.end_month)}` : ""}
                  </span>
                  {!r.end_month && (
                    <Button
                      variant="secondary"
                      className="pay-btn-sm"
                      onClick={() => setDialog({ kind: "end", id: r.id })}
                    >
                      End
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            <form className="pay-inline-form" onSubmit={addRecurring}>
              <fieldset disabled={busy}>
                <legend>Add an item every month</legend>
                <div className="pay-inline-grid recurring">
                  <Field label="Kind">
                    <select
                      value={recurring.kind}
                      onChange={(e) =>
                        setRecurring({ ...recurring, kind: e.target.value })
                      }
                    >
                      <option value="allowance">Allowance</option>
                      <option value="deduction">Deduction</option>
                    </select>
                  </Field>
                  <Field label="Name">
                    <input
                      placeholder="e.g. Fuel"
                      required
                      minLength={2}
                      maxLength={60}
                      value={recurring.label}
                      onChange={(e) =>
                        setRecurring({ ...recurring, label: e.target.value })
                      }
                    />
                  </Field>
                  <Field
                    label={
                      <>
                        Amount<span className="visually-hidden"> (Rs)</span>
                      </>
                    }
                    prefix="Rs"
                  >
                    <input
                      inputMode="decimal"
                      placeholder="e.g. 5000"
                      required
                      pattern="\d{1,8}(\.\d{1,2})?"
                      value={recurring.amount}
                      onChange={(e) =>
                        setRecurring({ ...recurring, amount: e.target.value })
                      }
                    />
                  </Field>
                  <Field label="First month">
                    <input
                      type="month"
                      required
                      value={recurring.start_month}
                      onChange={(e) =>
                        setRecurring({
                          ...recurring,
                          start_month: e.target.value,
                        })
                      }
                    />
                  </Field>
                  <Field label="Last month (optional)">
                    <input
                      type="month"
                      value={recurring.end_month}
                      onChange={(e) =>
                        setRecurring({
                          ...recurring,
                          end_month: e.target.value,
                        })
                      }
                    />
                  </Field>
                  <Button type="submit" className="pay-inline-submit">
                    Add
                  </Button>
                </div>
              </fieldset>
            </form>

            <div className="pay-file__head">
              <h3>One-time items for {monthLabel(month)}</h3>
              <small>Bonuses, advances and other single amounts</small>
            </div>
            <ul className="pay-history-list">
              {q.data.adjustments.map((a) => (
                <li key={a.id} className={a.voided_at ? "withdrawn" : ""}>
                  <span>
                    <strong>
                      {ADJUSTMENT_KINDS.find(([k]) => k === a.kind)?.[1]}
                    </strong>{" "}
                    {a.kind === "waiver"
                      ? `${a.waiver_rule.replace("_", " ")} on ${fullDayLabel(a.waiver_day)}`
                      : rupees(a.amount)}
                    <small>
                      {a.reason}
                      {a.reference && ` · Ref ${a.reference}`}
                      {a.voided_at && ` · Voided: ${a.void_reason}`}
                    </small>
                  </span>
                  {!a.voided_at && (
                    <Button
                      variant="secondary"
                      className="pay-btn-sm"
                      onClick={() => setDialog({ kind: "void", id: a.id })}
                    >
                      Void
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            <form className="pay-inline-form" onSubmit={addItem}>
              <fieldset disabled={busy}>
                <legend>Add a one-time item</legend>
                <div className="pay-inline-grid one-time">
                  <Field label="Item">
                    <select
                      value={item.kind}
                      onChange={(e) =>
                        setItem({ ...item, kind: e.target.value })
                      }
                    >
                      {ADJUSTMENT_KINDS.filter(([k]) => k !== "waiver").map(
                        ([key, label]) => (
                          <option key={key} value={key}>
                            {label}
                          </option>
                        ),
                      )}
                    </select>
                  </Field>
                  <Field
                    label={
                      <>
                        Amount<span className="visually-hidden"> (Rs)</span>
                      </>
                    }
                    prefix="Rs"
                  >
                    <input
                      inputMode="decimal"
                      placeholder="e.g. 5000"
                      required
                      pattern="\d{1,8}(\.\d{1,2})?"
                      value={item.amount}
                      onChange={(e) =>
                        setItem({ ...item, amount: e.target.value })
                      }
                    />
                  </Field>
                  <Field label="Reason">
                    <input
                      placeholder="Why this amount"
                      required
                      minLength={3}
                      maxLength={300}
                      value={item.reason}
                      onChange={(e) =>
                        setItem({ ...item, reason: e.target.value })
                      }
                    />
                  </Field>
                  <Field label="Reference (optional)">
                    <input
                      maxLength={80}
                      value={item.reference}
                      onChange={(e) =>
                        setItem({ ...item, reference: e.target.value })
                      }
                    />
                  </Field>
                  <Button type="submit" className="pay-inline-submit">
                    Add
                  </Button>
                </div>
              </fieldset>
            </form>

            <div className="pay-file__head">
              <h3>Payroll history</h3>
            </div>
            <ul className="pay-history-list compact">
              {q.data.history.map((h, n) => (
                <li key={n}>
                  <span>
                    <strong>
                      {h.action.replace("payroll.", "").replace(/_/g, " ")}
                    </strong>
                    {h.month && ` · ${monthLabel(h.month)}`} · {h.by || "—"} ·{" "}
                    {date(h.at)}
                    {h.reason && <small>{h.reason}</small>}
                  </span>
                </li>
              ))}
              {!q.data.history.length && (
                <li className="pay-history-empty">No payroll changes yet.</li>
              )}
            </ul>
          </div>
        )}
      </div>
      {dialog?.kind === "salary" && (
        <Modal
          title={`Salary for ${name}`}
          subtitle="A new salary applies from its date. The current one stays in the history."
          onClose={() => setDialog(null)}
          className="pay-sheet pay-sheet--md"
        >
          <SalaryForm
            onSubmit={(body) => post(`${base}/salary`, body, "Salary saved")}
            onCancel={() => setDialog(null)}
          />
        </Modal>
      )}
      {dialog?.kind === "withdraw" && (
        <ReasonDialog
          title="Withdraw this salary entry"
          intro="It stops applying from its date. A salary a finalized payroll used cannot be withdrawn."
          confirm="Withdraw"
          onClose={() => setDialog(null)}
          onSubmit={(body) =>
            post(
              `/admin/attendance/payroll/salary/${dialog.id}/withdraw`,
              body,
              "Salary entry withdrawn",
            )
          }
        />
      )}
      {dialog?.kind === "end" && (
        <ReasonDialog
          title="End this item"
          intro={`It applies up to and including ${monthLabel(month)}.`}
          confirm="End item"
          onClose={() => setDialog(null)}
          onSubmit={(body) =>
            post(
              `/admin/attendance/payroll/recurring/${dialog.id}/end`,
              { ...body, end_month: month },
              "Item ended",
            )
          }
        />
      )}
      {dialog?.kind === "void" && (
        <ReasonDialog
          title="Void this item"
          confirm="Void"
          onClose={() => setDialog(null)}
          onSubmit={(body) =>
            post(
              `/admin/attendance/payroll/adjustments/${dialog.id}/void`,
              body,
              "Item voided",
            )
          }
        />
      )}
      {dialog?.kind === "waive" && (
        <ReasonDialog
          title={`Waive ${dialog.rule.replace("_", " ")} on ${fullDayLabel(dialog.day)}`}
          intro="The day stays in attendance; only this charge is cancelled."
          confirm="Waive"
          onClose={() => setDialog(null)}
          onSubmit={(body) =>
            post(
              `${base}/adjustments`,
              {
                month,
                kind: "waiver",
                waiver_rule: dialog.rule,
                waiver_day: dialog.day,
                ...body,
              },
              "Charge waived",
            )
          }
        />
      )}
      {dialog?.kind === "absence" && (
        <ReasonDialog
          title={`${dialog.decision === "excused" ? "Excuse" : "Mark unauthorized"}: ${fullDayLabel(dialog.day)}`}
          intro={
            dialog.decision === "excused"
              ? "No absence deduction for this day."
              : "The absence rule (if on) charges this day. The attendance record is not changed."
          }
          confirm="Save decision"
          onClose={() => setDialog(null)}
          onSubmit={({ reason }) =>
            post(
              `${base}/absences`,
              { day: dialog.day, decision: dialog.decision, reason },
              "Decision saved",
            )
          }
        />
      )}
      {dialog?.kind === "amend" && (
        <ReasonDialog
          title={`Amend ${name}'s ${monthLabel(month)} slip`}
          intro="The CRM recalculates from today's data and issues a new slip version; the earlier version is kept, marked superseded."
          confirm="Issue amended slip"
          withReference
          referenceRequired={run?.status === "locked"}
          onClose={() => setDialog(null)}
          onSubmit={(body) =>
            post(
              `/admin/attendance/payroll/runs/${run.id}/amend`,
              { employee_id: id, ...body },
              "Amended slip issued",
            )
          }
        />
      )}
    </Modal>
  );
}
