import { useMemo, useState } from "react";
import { Check, Download, Search } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, retryQuery } from "../../../lib/api";
import {
  RUN_STEPS,
  blockingIssues,
  currentMonth,
  invalidatePayroll,
  monthLabel,
  payrollKeys,
  runStatusLabel,
} from "../../../lib/payroll";
import {
  Button,
  ErrorBox,
  Loader,
  Modal,
  Table,
  useToast,
} from "../../common/UI";
import { Money, Provisional, ReasonDialog } from "./PayrollParts";
import { downloadMonthSlips } from "./PayrollSlips";
// The month's payroll: summary, each employee once (Team Leads included,
// never twice), and the lifecycle Draft → Attendance review → Ready for
// approval → Finalized → Locked.
const FILTERS = [
  ["all", "Everyone"],
  ["attention", "Needs attention"],
  ["late", "Over the late allowance"],
  ["leave", "Over the leave allowance"],
  ["absent", "Absences to review"],
];
export default function PayrollMonth({ month, openEmployee }) {
  const qc = useQueryClient(),
    toast = useToast();
  const [filter, setFilter] = useState("all"),
    [search, setSearch] = useState(""),
    [department, setDepartment] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [dialog, setDialog] = useState(null),
    [downloading, setDownloading] = useState(false);
  const q = useQuery({
    queryKey: payrollKeys.overview(month),
    queryFn: ({ signal }) =>
      api(`/admin/attendance/payroll/overview?month=${month}`, { signal }),
    retry: retryQuery,
  });
  const data = q.data;
  const run = data?.run || null;
  const rows = useMemo(
    () => (data?.rows || []).map((row) => ({ ...row, id: row.employee.id })),
    [data],
  );
  const departments = useMemo(
    () =>
      [
        ...new Set(rows.map((r) => r.employee.department).filter(Boolean)),
      ].sort(),
    [rows],
  );
  const shown = rows.filter((row) => {
    const a = row.attendance || {};
    if (
      search &&
      !`${row.employee.name} ${row.employee.uid ?? ""}`
        .toLowerCase()
        .includes(search.toLowerCase())
    )
      return false;
    if (department && row.employee.department !== department) return false;
    if (filter === "attention") return blockingIssues(row).length > 0;
    if (filter === "late") return a.late_charged > 0;
    if (filter === "leave") return a.leave_extra > 0;
    if (filter === "absent") return a.absent_pending > 0;
    return true;
  });
  async function act(path, body, message) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api(path, { method: "POST", body });
      invalidatePayroll(qc);
      toast(message);
      setDialog(null);
    } catch (e) {
      setError(e.message);
      if (dialog) throw e;
    } finally {
      setBusy(false);
    }
  }
  async function downloadAll() {
    setDownloading(true);
    try {
      await downloadMonthSlips(month);
    } catch (e) {
      toast(e.message);
    } finally {
      setDownloading(false);
    }
  }
  const move = (to, message, extra = {}) =>
    act(
      `/admin/attendance/payroll/runs/${run.id}/move`,
      { to, version: run.version, ...extra },
      message,
    );
  if (q.isLoading) return <Loader variant="cards" rows={4} />;
  if (q.error) return <ErrorBox error={q.error.message} />;
  const t = data.totals || {};
  const provisional = month >= currentMonth();
  const step = RUN_STEPS.findIndex(([key]) => key === run?.status);
  const columns = [
    {
      key: "employee",
      label: "Employee",
      render: (row) => (
        <button
          type="button"
          className="pay-person"
          onClick={() => openEmployee(row.id)}
        >
          <strong>{row.employee.name}</strong>
          <small>
            {[
              row.employee.uid && `#${row.employee.uid}`,
              row.employee.department,
            ]
              .filter(Boolean)
              .join(" · ") || row.employee.role}
          </small>
        </button>
      ),
    },
    {
      key: "base",
      label: "Basic",
      render: (row) => <Money value={row.items?.[0]?.amount} />,
    },
    {
      key: "present",
      label: "Present",
      render: (row) =>
        `${row.attendance.present} / ${row.attendance.scheduled}`,
    },
    {
      key: "late",
      label: "Late",
      render: (row) => (
        <span className={row.attendance.late_charged ? "pay-over" : ""}>
          {row.attendance.late}
          {row.attendance.late_charged > 0 &&
            ` (${row.attendance.late_charged} charged)`}
        </span>
      ),
    },
    {
      key: "leave",
      label: "Approved off",
      render: (row) => (
        <span className={row.attendance.leave_extra ? "pay-over" : ""}>
          {row.attendance.leave} of {row.attendance.leave_allowed}
          {row.attendance.unpaid_leave > 0 &&
            ` · ${row.attendance.unpaid_leave} unpaid`}
        </span>
      ),
    },
    {
      key: "absent",
      label: "Absent",
      render: (row) =>
        row.attendance.absent_pending
          ? `${row.attendance.absent} (${row.attendance.absent_pending} to review)`
          : row.attendance.absent,
    },
    {
      key: "missed",
      label: "Missed checkout",
      render: (row) => row.attendance.missed_checkout,
    },
    {
      key: "deductions",
      label: "Deductions",
      render: (row) => <Money value={row.totals.deductions} />,
    },
    {
      key: "net",
      label: "Net pay",
      render: (row) => <Money value={row.totals.net} strong />,
    },
    {
      key: "state",
      label: "Review",
      render: (row) =>
        row.slip ? (
          <span className="pay-chip ok">{row.slip.reference}</span>
        ) : blockingIssues(row).length ? (
          <span className="pay-chip blocking">
            {blockingIssues(row).length} to resolve
          </span>
        ) : (
          <span className="pay-chip ok">Ready</span>
        ),
    },
  ];
  return (
    <>
      <section className="pay-summary-block" aria-label="Payroll summary">
        <div className="pay-cards">
          {[
            ["Employees", t.employees ?? 0],
            ["Gross pay", <Money key="g" value={t.gross} />],
            ["Deductions", <Money key="d" value={t.deductions} />],
            ["Net pay", <Money key="n" value={t.net} strong />, "gold"],
          ].map(([label, value, tone]) => (
            <div key={label} className={`pay-card ${tone || ""}`}>
              <span>{label}</span>
              <strong>{value}</strong>
            </div>
          ))}
        </div>
        <div className="pay-stats">
          {[
            [
              "Over late allowance",
              t.over_late ?? 0,
              t.over_late ? "gold" : "",
            ],
            [
              "Over leave allowance",
              t.over_leave ?? 0,
              t.over_leave ? "gold" : "",
            ],
            ["Need attention", t.blocking ?? 0, t.blocking ? "warn" : ""],
            ["Slips issued", data.slips ?? 0, data.slips ? "ok" : ""],
          ].map(([label, value, tone]) => (
            <div key={label} className={`pay-stat ${tone}`}>
              <strong>{value}</strong>
              <span>{label}</span>
            </div>
          ))}
        </div>
      </section>
      <section
        className="panel pay-panel pay-run"
        aria-labelledby="pay-run-title"
      >
        <div className="pay-panel__head">
          <h3 id="pay-run-title">
            Payroll for {monthLabel(month)} <Provisional show={provisional} />
          </h3>
          <span className={`pay-chip run-${run?.status || "none"}`}>
            {runStatusLabel(run?.status)}
          </span>
        </div>
        <ol className="pay-steps" aria-label="Payroll steps">
          {RUN_STEPS.map(([key, label], n) => (
            <li
              key={key}
              className={n < step ? "done" : n === step ? "current" : ""}
              aria-current={n === step ? "step" : undefined}
            >
              <span className="pay-steps__dot" aria-hidden="true">
                {n < step ? <Check size={13} strokeWidth={3} /> : n + 1}
              </span>
              <span className="pay-steps__label">{label}</span>
            </li>
          ))}
        </ol>
        <ErrorBox error={error} />
        <div className="pay-next">
          <p className="pay-next__text">
            {!run &&
              "Starting a payroll takes a copy of each employee's figures. Nothing is paid or sent until it is finalized."}
            {run?.status === "draft" &&
              "Draft: recalculate as attendance changes, then review absences, corrections and adjustments."}
            {run?.status === "review" &&
              "Attendance review: resolve each employee's issues (open an employee). Ready for approval needs none left."}
            {run?.status === "ready" &&
              "Ready for approval: finalizing issues each employee's salary slip and tells them it is ready (without amounts)."}
            {run?.status === "finalized" &&
              "Finalized: changes for this month are amendments, each with a reason, issuing a new slip version."}
            {run?.status === "locked" &&
              "Locked: amendments need an approval reference."}
            {run?.status === "cancelled" &&
              "Cancelled: this payroll was set aside."}
          </p>
          <div className="pay-actions">
            {!run && (
              <Button
                disabled={busy || month > currentMonth()}
                onClick={() =>
                  act(
                    "/admin/attendance/payroll/runs",
                    { month },
                    "Payroll started as a draft",
                  )
                }
              >
                Start payroll for {monthLabel(month)}
              </Button>
            )}
            {run && ["draft", "review"].includes(run.status) && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  act(
                    `/admin/attendance/payroll/runs/${run.id}/recalculate`,
                    { version: run.version },
                    "Recalculated from today's attendance",
                  )
                }
              >
                Recalculate
              </Button>
            )}
            {run?.status === "draft" && (
              <>
                <Button
                  disabled={busy}
                  onClick={() => move("review", "Moved to attendance review")}
                >
                  Start attendance review
                </Button>
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => setDialog({ kind: "cancel" })}
                >
                  Cancel payroll
                </Button>
              </>
            )}
            {run?.status === "review" && (
              <>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => move("draft", "Back to draft")}
                >
                  Back to draft
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => move("ready", "Ready for approval")}
                >
                  Ready for approval
                </Button>
              </>
            )}
            {run?.status === "ready" && (
              <>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => move("review", "Back to attendance review")}
                >
                  Back to review
                </Button>
                <Button
                  disabled={busy || provisional}
                  title={provisional ? "Finalize after the month is over" : ""}
                  onClick={() => setDialog({ kind: "finalize" })}
                >
                  Finalize and issue slips
                </Button>
              </>
            )}
            {["finalized", "locked"].includes(run?.status) &&
              data.slips > 0 && (
                <Button
                  variant="secondary"
                  disabled={downloading}
                  onClick={downloadAll}
                >
                  <Download size={15} aria-hidden="true" />
                  {downloading ? "Preparing…" : "Download all slips (PDF)"}
                </Button>
              )}
            {run?.status === "finalized" && (
              <Button
                disabled={busy}
                onClick={() => setDialog({ kind: "lock" })}
              >
                Lock {monthLabel(month)}
              </Button>
            )}
          </div>
        </div>
      </section>
      <section className="panel pay-panel" aria-labelledby="pay-people-title">
        <div className="pay-panel__head">
          <div>
            <h3 id="pay-people-title">Employees</h3>
            <p className="pay-panel__lead">
              Each employee once. Open a name for every amount, explained.
            </p>
          </div>
          <span className="pay-count">
            {shown.length} of {rows.length}
          </span>
        </div>
        <div className="pay-filters">
          <label className="pay-search">
            <span className="visually-hidden">Search</span>
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search name or ID"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <label className="pay-select">
            <span className="visually-hidden">Department</span>
            <select
              value={department}
              onChange={(e) => setDepartment(e.target.value)}
            >
              <option value="">All departments</option>
              {departments.map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          </label>
          <div className="pay-segments" role="group" aria-label="Show">
            {FILTERS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                className={filter === key ? "active" : ""}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="pay-table">
          <Table
            columns={columns}
            rows={shown}
            empty={
              rows.length
                ? "No employee matches these filters."
                : "No one is on payroll this month. Enter salaries under Employee salaries (payroll on) for employees with attendance this month."
            }
          />
        </div>
      </section>
      {dialog?.kind === "finalize" && (
        <Modal
          title={`Finalize ${monthLabel(month)}?`}
          onClose={() => !busy && setDialog(null)}
          className="pay-sheet pay-sheet--sm"
        >
          <div className="pay-sheet-body pay-stack">
            <div className="pay-confirm-total">
              <span>
                {t.employees} employee{t.employees === 1 ? "" : "s"} · total net
                pay
              </span>
              <Money value={t.net} strong />
            </div>
            <p>
              This issues a salary slip to each employee and tells them it is
              ready. The CRM first checks that attendance, salaries and rules
              have not changed since the payroll was made ready.
            </p>
          </div>
          <footer className="pay-sheet-footer">
            <ErrorBox error={error} />
            <div className="pay-sheet-footer__row">
              <span />
              <div className="pay-sheet-footer__actions">
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setDialog(null)}
                >
                  Not yet
                </Button>
                <Button
                  disabled={busy}
                  onClick={() =>
                    move("finalized", "Payroll finalized: slips issued").catch(
                      () => {},
                    )
                  }
                >
                  {busy ? "Finalizing…" : "Finalize and issue slips"}
                </Button>
              </div>
            </div>
          </footer>
        </Modal>
      )}
      {dialog?.kind === "lock" && (
        <ReasonDialog
          title={`Lock ${monthLabel(month)}`}
          intro="After locking, any change needs an amendment with an approval reference."
          confirm="Lock month"
          onClose={() => setDialog(null)}
          onSubmit={(body) => move("locked", "Month locked", body)}
        />
      )}
      {dialog?.kind === "cancel" && (
        <ReasonDialog
          title="Cancel this payroll"
          intro="The draft is set aside; you can start the month again."
          confirm="Cancel payroll"
          onClose={() => setDialog(null)}
          onSubmit={(body) => move("cancelled", "Payroll cancelled", body)}
        />
      )}
    </>
  );
}
