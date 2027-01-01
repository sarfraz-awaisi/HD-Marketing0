import { useState } from "react";
import { Download } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { api, date, download, retryQuery } from "../../../lib/api";
import { monthLabel, payrollKeys, runStatusLabel } from "../../../lib/payroll";
import { Button, ErrorBox, Loader, Table, useToast } from "../../common/UI";
import { Money, Switch } from "./PayrollParts";
// Salary slips (rendered on request from the stored, finalized copy; never
// kept as files) and every payroll month so far.
export async function downloadSlip(path, reference) {
  const blob = await api(path, { download: true });
  download(blob, `salary-slip-${reference}.pdf`);
}
// Every issued slip of a month ("2026-12") in one PDF: a summary page, then
// each employee's full slip.
export async function downloadMonthSlips(month) {
  const blob = await api(`/admin/attendance/payroll/slips/pdf?month=${month}`, {
    download: true,
  });
  download(blob, `salary-slips-${month}.pdf`);
}
export default function PayrollSlips({ month }) {
  const toast = useToast();
  const [busy, setBusy] = useState(null),
    [all, setAll] = useState(false);
  const runs = useQuery({
    queryKey: payrollKeys.runs,
    queryFn: ({ signal }) => api("/admin/attendance/payroll/runs", { signal }),
    retry: retryQuery,
  });
  const slips = useQuery({
    queryKey: payrollKeys.slips(all ? null : month),
    queryFn: ({ signal }) =>
      api(`/admin/attendance/payroll/slips${all ? "" : `?month=${month}`}`, {
        signal,
      }),
    retry: retryQuery,
  });
  async function get(slip) {
    setBusy(slip.id);
    try {
      await downloadSlip(
        `/admin/attendance/payroll/slips/${slip.id}/pdf`,
        slip.reference,
      );
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(null);
    }
  }
  async function getAll() {
    setBusy("all");
    try {
      await downloadMonthSlips(month);
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(null);
    }
  }
  const anyIssued =
    !all && (slips.data || []).some((s) => s.status === "issued");
  return (
    <>
      <section className="panel pay-panel" aria-labelledby="pay-slips-title">
        <div className="pay-panel__head">
          <div>
            <h3 id="pay-slips-title">
              Salary slips {all ? "(all months)" : `· ${monthLabel(month)}`}
            </h3>
            <p className="pay-panel__lead">
              Slips are issued when a payroll is finalized and made on request:
              never stored as files.
            </p>
          </div>
          <div className="pay-actions">
            {anyIssued && (
              <Button
                variant="secondary"
                className="pay-btn-sm"
                disabled={busy === "all"}
                onClick={getAll}
              >
                <Download size={15} aria-hidden="true" />
                {busy === "all" ? "Preparing…" : "Download all (one PDF)"}
              </Button>
            )}
            <Switch
              checked={all}
              onChange={setAll}
              label="All months"
              className="pay-switch--inline"
            />
          </div>
        </div>
        {slips.isLoading && <Loader variant="table" />}
        {slips.error && <ErrorBox error={slips.error.message} />}
        {slips.data && (
          <div className="pay-table">
            <Table
              rows={slips.data}
              empty="No slips: they are issued when a payroll is finalized."
              columns={[
                {
                  key: "employee",
                  label: "Employee",
                  render: (s) => (
                    <span>
                      <strong>{s.employee?.name}</strong>
                      <small className="pay-sub">{monthLabel(s.month)}</small>
                    </span>
                  ),
                },
                { key: "reference", label: "Reference" },
                {
                  key: "version",
                  label: "Version",
                  render: (s) => (
                    <span
                      className={`pay-chip ${s.status === "issued" ? "ok" : ""}`}
                    >
                      v{s.version} · {s.status}
                    </span>
                  ),
                },
                {
                  key: "net",
                  label: "Net pay",
                  render: (s) => <Money value={s.net} strong />,
                },
                {
                  key: "issued",
                  label: "Issued",
                  render: (s) => date(s.issued_at),
                },
                {
                  key: "pdf",
                  label: "",
                  render: (s) => (
                    <Button
                      variant="secondary"
                      className="pay-btn-sm"
                      disabled={busy === s.id}
                      onClick={() => get(s)}
                    >
                      <Download size={15} aria-hidden="true" />
                      {busy === s.id ? "Preparing…" : "Download PDF"}
                    </Button>
                  ),
                },
              ]}
            />
          </div>
        )}
      </section>
      <section className="panel pay-panel" aria-labelledby="pay-runs-title">
        <div className="pay-panel__head">
          <div>
            <h3 id="pay-runs-title">Payroll history</h3>
            <p className="pay-panel__lead">Every payroll month so far.</p>
          </div>
        </div>
        {runs.isLoading && <Loader variant="table" />}
        {runs.error && <ErrorBox error={runs.error.message} />}
        {runs.data && (
          <div className="pay-table">
            <Table
              rows={runs.data}
              empty="No payroll has been started yet."
              columns={[
                { key: "month", label: "Month", render: (r) => r.month_name },
                {
                  key: "status",
                  label: "Status",
                  render: (r) => (
                    <span className={`pay-chip run-${r.status}`}>
                      {runStatusLabel(r.status)}
                    </span>
                  ),
                },
                { key: "employees", label: "Employees" },
                {
                  key: "net",
                  label: "Net pay",
                  render: (r) => <Money value={r.net} />,
                },
                {
                  key: "finalized",
                  label: "Finalized",
                  render: (r) =>
                    r.finalized_at
                      ? `${date(r.finalized_at)}${r.finalized_by ? ` · ${r.finalized_by}` : ""}`
                      : "—",
                },
                { key: "amendments", label: "Amendments" },
              ]}
            />
          </div>
        )}
      </section>
    </>
  );
}
