import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Download, Wallet } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { api, date, retryQuery } from "../../lib/api";
import {
  currentMonth,
  monthLabel,
  payrollKeys,
  rupees,
  shiftMonth,
} from "../../lib/payroll";
import { Button, ErrorBox, Loader, useToast } from "../common/UI";
import { ItemsTable, Money, Provisional } from "./payroll/PayrollParts";
import { downloadSlip } from "./payroll/PayrollSlips";
import "../../styles/payroll.css";
// My attendance → Salary (update 105): this month's late and leave
// allowances against the attendance rules, a provisional estimate only when
// the administrator allows it, and my salary slips. Read-only: nothing here
// changes attendance or pay. Notification links open it with ?section=salary.
function Allowance({ label, used, free, unit, extra, note }) {
  const pct = free > 0 ? Math.min(100, Math.round((used / free) * 100)) : 100;
  return (
    <div className={`pay-allowance ${extra > 0 ? "over" : ""}`}>
      <div className="pay-allowance-head">
        <span>{label}</span>
        <strong>
          {used} of {free} free
        </strong>
      </div>
      <div
        className="pay-bar"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={free}
        aria-valuenow={Math.min(used, free)}
      >
        <span style={{ width: `${pct}%` }} />
      </div>
      <small>
        {extra > 0
          ? `${extra} ${unit} beyond the allowance${note ? ` · ${note}` : ""}`
          : free - used > 0
            ? `${free - used} ${unit} left this month`
            : `No free ${unit} left this month`}
      </small>
    </div>
  );
}
export default function MySalary() {
  const toast = useToast();
  const [params] = useSearchParams();
  const [month, setMonth] = useState(currentMonth()),
    [busy, setBusy] = useState(null);
  const q = useQuery({
    queryKey: payrollKeys.mine(month),
    queryFn: ({ signal }) =>
      api(`/attendance/salary?month=${month}`, { signal }),
    retry: retryQuery,
  });
  const slips = useQuery({
    queryKey: payrollKeys.mySlips,
    queryFn: ({ signal }) => api("/attendance/salary/slips", { signal }),
    retry: retryQuery,
  });
  useEffect(() => {
    if (q.data && params.get("section") === "salary")
      document.getElementById("salary")?.scrollIntoView?.();
  }, [q.data, params]);
  async function get(slip) {
    setBusy(slip.id);
    try {
      await downloadSlip(
        `/attendance/salary/slips/${slip.id}/pdf`,
        slip.reference,
      );
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(null);
    }
  }
  const d = q.data;
  const a = d?.attendance || {};
  const r = d?.rules;
  return (
    <section
      className="panel pay-panel my-salary"
      id="salary"
      aria-labelledby="salary-title"
    >
      <div className="pay-panel__head">
        <div className="pay-title-icon">
          <span aria-hidden="true">
            <Wallet size={18} strokeWidth={1.8} />
          </span>
          <div>
            <h2 id="salary-title">Salary</h2>
            <p className="pay-panel__lead">
              Your attendance allowances this month and your salary slips.
            </p>
          </div>
        </div>
      </div>
      <div className="pay-month compact" role="group" aria-label="Month">
        <button
          type="button"
          aria-label="Previous month"
          onClick={() => setMonth(shiftMonth(month, -1))}
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <strong>{monthLabel(month)}</strong>
        <button
          type="button"
          aria-label="Next month"
          disabled={month >= currentMonth()}
          onClick={() => setMonth(shiftMonth(month, 1))}
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>
        <Provisional show={d?.provisional} />
      </div>
      {q.isLoading && <Loader rows={3} />}
      {q.error && <ErrorBox error={q.error.message} />}
      {d && !r && (
        <p className="pay-off-note">
          No attendance rules apply to {monthLabel(month)}: attendance does not
          change your pay this month.
        </p>
      )}
      {d && r && (
        <>
          <div className="pay-allowances">
            {r.late.enabled && (
              <Allowance
                label="Late arrivals"
                used={a.late}
                free={r.late.free_per_month}
                extra={Math.max(0, a.late - r.late.free_per_month)}
                unit="late arrival(s)"
                note={`${rupees(r.late.fine)} each${a.late_waived ? `, ${a.late_waived} waived` : ""}`}
              />
            )}
            {r.leave.enabled && (
              <Allowance
                label="Approved off"
                used={a.leave}
                free={a.leave_allowed}
                extra={a.leave_extra}
                unit="day(s)"
                note={`each may cost ${r.leave.extra_multiplier}× a day's pay`}
              />
            )}
          </div>
          <div className="attendance-stats">
            {[
              ["Present days", a.present],
              ["Unpaid leave", a.unpaid_leave],
              ["Absent", a.absent],
              [
                "Missed checkouts",
                `${a.missed_checkout}${a.missed_checkout > r.missed_checkout.serious_after ? " (serious)" : ""}`,
              ],
              ["Early departures", a.early_departure],
              ["Late fines", <Money key="lf" value={d.late_fine_total} />],
            ].map(([label, value]) => (
              <div key={label}>
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
            ))}
          </div>
          {a.missed_checkout > r.missed_checkout.serious_after && (
            <p className="pay-note" role="status">
              More than {r.missed_checkout.serious_after} missed checkouts this
              month is a serious attendance violation. Ask for a correction if a
              checkout was missed by mistake.
            </p>
          )}
          {d.items.length > 0 && (
            <details className="pay-details">
              <summary>Attendance items this month ({d.items.length})</summary>
              <ItemsTable items={d.items} />
            </details>
          )}
          {d.estimate ? (
            <div className="pay-totals mine" aria-label="Estimate">
              <div>
                <span>Gross</span>
                <Money value={d.estimate.totals.gross} />
              </div>
              <div>
                <span>Deductions</span>
                <Money value={d.estimate.totals.deductions} />
              </div>
              <div className="net">
                <span>
                  Estimated net <Provisional show />
                </span>
                <Money value={d.estimate.totals.net} strong />
              </div>
            </div>
          ) : (
            <p className="field-hint">
              Your pay is confirmed on your salary slip once payroll is
              finalized. Amounts that depend on your salary are not shown before
              then.
            </p>
          )}
        </>
      )}
      <h3 className="pay-subtitle">My salary slips</h3>
      {slips.error && <ErrorBox error={slips.error.message} />}
      {slips.data && !slips.data.length && (
        <p className="field-hint">No salary slips yet.</p>
      )}
      {slips.data?.length > 0 && (
        <ul className="pay-slip-list">
          {slips.data.map((s) => (
            <li
              key={s.id}
              className={s.status === "superseded" ? "withdrawn" : ""}
            >
              <span>
                <strong>{s.month_name}</strong>
                <small>
                  {s.reference} · v{s.version}
                  {s.status === "superseded"
                    ? " · replaced by a later version"
                    : ""}{" "}
                  · {date(s.issued_at)}
                </small>
              </span>
              <Money value={s.net} strong />
              <Button
                variant="secondary"
                className="pay-btn-sm"
                disabled={busy === s.id}
                onClick={() => get(s)}
              >
                <Download size={15} aria-hidden="true" />
                {busy === s.id ? "Preparing…" : "Download PDF"}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
