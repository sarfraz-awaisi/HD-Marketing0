import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, retryQuery } from "../../../lib/api";
import { fullDayLabel } from "../../../lib/calendar";
import { invalidatePayroll, payrollKeys } from "../../../lib/payroll";
import {
  ErrorBox,
  Loader,
  Modal,
  Table,
  Button,
  useToast,
} from "../../common/UI";
import { Money } from "./PayrollParts";
import SalaryForm from "./SalaryForm";
// Employee salary setup: everyone once, with the salary in force today and
// any change already entered for a later date.
export default function PayrollSalaries({ openEmployee }) {
  const qc = useQueryClient(),
    toast = useToast();
  const [search, setSearch] = useState(""),
    [show, setShow] = useState("active"),
    [editing, setEditing] = useState(null);
  const q = useQuery({
    queryKey: payrollKeys.staff,
    queryFn: ({ signal }) => api("/admin/attendance/payroll/staff", { signal }),
    retry: retryQuery,
  });
  if (q.isLoading) return <Loader variant="table" />;
  if (q.error) return <ErrorBox error={q.error.message} />;
  const rows = q.data.filter(
    (p) =>
      (show === "all" ||
        (show === "active"
          ? p.active
          : show === "missing"
            ? p.active && !p.salary
            : !p.active)) &&
      `${p.name} ${p.uid ?? ""}`.toLowerCase().includes(search.toLowerCase()),
  );
  const missing = q.data.filter((p) => p.active && !p.salary).length;
  return (
    <section className="panel" aria-labelledby="pay-salaries-title">
      <div className="panel-heading">
        <h3 id="pay-salaries-title">Employee salaries</h3>
        {missing > 0 && (
          <span className="pay-chip blocking">
            {missing} active without a salary
          </span>
        )}
      </div>
      <div className="pay-filters">
        <input
          type="search"
          aria-label="Search"
          placeholder="Search name or ID"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="pay-segments" role="group" aria-label="Show">
          {[
            ["active", "Active"],
            ["missing", "No salary yet"],
            ["inactive", "Inactive"],
            ["all", "All"],
          ].map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={show === key}
              className={show === key ? "active" : ""}
              onClick={() => setShow(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <Table
        rows={rows}
        empty="No employee matches."
        columns={[
          {
            key: "name",
            label: "Employee",
            render: (p) => (
              <button
                type="button"
                className="pay-person"
                onClick={() => openEmployee(p.id)}
              >
                <strong>{p.name}</strong>
                <small>
                  {[p.uid && `#${p.uid}`, p.job_title || p.role, p.department]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
              </button>
            ),
          },
          {
            key: "salary",
            label: "Monthly salary",
            render: (p) =>
              p.salary ? (
                <span>
                  <Money value={p.salary.base_salary} strong />
                  <small className="pay-sub">
                    since {fullDayLabel(p.salary.effective_from)}
                    {!p.salary.payroll_included && " · not on payroll"}
                  </small>
                </span>
              ) : (
                <span className="field-hint">Not entered</span>
              ),
          },
          {
            key: "next",
            label: "Next change",
            render: (p) =>
              p.next_salary ? (
                <span>
                  <Money value={p.next_salary.base_salary} />
                  <small className="pay-sub">
                    from {fullDayLabel(p.next_salary.effective_from)}
                  </small>
                </span>
              ) : (
                "—"
              ),
          },
          {
            key: "status",
            label: "Account",
            render: (p) => (p.active ? "Active" : "Inactive"),
          },
          {
            key: "actions",
            label: "",
            render: (p) => (
              <Button variant="secondary" onClick={() => setEditing(p)}>
                {p.salary ? "Change salary" : "Set salary"}
              </Button>
            ),
          },
        ]}
      />
      {editing && (
        <Modal
          title={`Salary for ${editing.name}`}
          onClose={() => setEditing(null)}
        >
          <SalaryForm
            onCancel={() => setEditing(null)}
            onSubmit={async (body) => {
              await api(
                `/admin/attendance/payroll/employees/${editing.id}/salary`,
                { method: "POST", body },
              );
              invalidatePayroll(qc);
              toast("Salary saved");
              setEditing(null);
            }}
          />
        </Modal>
      )}
    </section>
  );
}
