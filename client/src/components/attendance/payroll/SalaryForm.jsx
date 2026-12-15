import { useState } from "react";
import { todayPk } from "../../../lib/calendar";
import { Field, SheetFooter, Switch } from "./PayrollParts";
// A salary from a date (update 105). Earlier salaries stay in the history;
// a date inside a finalized month is refused by the CRM.
export default function SalaryForm({ onSubmit, onCancel }) {
  const [form, setForm] = useState({
      effective_from: todayPk().slice(0, 8) + "01",
      base_salary: "",
      salary_type: "monthly",
      payroll_included: true,
      remarks: "",
    }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (!/^\d{1,8}(\.\d{1,2})?$/.test(form.base_salary.trim()))
      return setError(
        "Enter the monthly salary in rupees (at most 2 decimals).",
      );
    setBusy(true);
    setError("");
    try {
      await onSubmit({
        effective_from: form.effective_from,
        base_salary: form.base_salary.trim(),
        salary_type: form.salary_type,
        payroll_included: form.payroll_included,
        ...(form.remarks.trim() ? { remarks: form.remarks.trim() } : {}),
      });
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }
  const set = (key) => (e) => setForm({ ...form, [key]: e.target.value });
  return (
    <form className="pay-form" onSubmit={submit}>
      <fieldset disabled={busy} className="pay-sheet-body pay-stack">
        <div className="pay-grid">
          <Field
            label="Monthly salary (PKR)"
            prefix="Rs"
            hint="Before any deductions."
          >
            <input
              inputMode="decimal"
              required
              placeholder="60000"
              value={form.base_salary}
              onChange={set("base_salary")}
            />
          </Field>
          <Field
            label="Effective from"
            hint="Earlier salaries stay in the history."
          >
            <input
              type="date"
              required
              value={form.effective_from}
              onChange={set("effective_from")}
            />
          </Field>
        </div>
        <Field label="Salary type">
          <select value={form.salary_type} onChange={set("salary_type")}>
            <option value="monthly">Monthly</option>
            <option value="fixed">Fixed</option>
            <option value="commission">Commission-based (basic part)</option>
          </select>
        </Field>
        <Switch
          checked={form.payroll_included}
          onChange={(value) => setForm({ ...form, payroll_included: value })}
          label="Include in monthly payroll"
          description="When off, the salary is kept on file but this employee is left out of payroll."
        />
        <Field label="Remarks (optional)">
          <input
            maxLength={300}
            placeholder="e.g. Annual increment"
            value={form.remarks}
            onChange={set("remarks")}
          />
        </Field>
      </fieldset>
      <SheetFooter
        error={error}
        busy={busy}
        onCancel={onCancel}
        submit="Save salary"
      />
    </form>
  );
}
