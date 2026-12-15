import { useState } from "react";
import { todayPk } from "../../../lib/calendar";
import { Button, ErrorBox } from "../../common/UI";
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
  const set = (key) => (e) =>
    setForm({
      ...form,
      [key]: e.target.type === "checkbox" ? e.target.checked : e.target.value,
    });
  return (
    <form className="pay-form" onSubmit={submit}>
      <fieldset disabled={busy} className="form-grid">
        <label>
          Monthly salary (PKR)
          <input
            inputMode="decimal"
            required
            placeholder="e.g. 60000"
            value={form.base_salary}
            onChange={set("base_salary")}
          />
        </label>
        <label>
          Effective from
          <input
            type="date"
            required
            value={form.effective_from}
            onChange={set("effective_from")}
          />
        </label>
        <label>
          Salary type
          <select value={form.salary_type} onChange={set("salary_type")}>
            <option value="monthly">Monthly</option>
            <option value="fixed">Fixed</option>
            <option value="commission">Commission-based (basic part)</option>
          </select>
        </label>
        <label className="pay-check">
          <input
            type="checkbox"
            checked={form.payroll_included}
            onChange={set("payroll_included")}
          />
          Include in monthly payroll
        </label>
        <label className="span-2">
          Remarks (optional)
          <input
            maxLength={300}
            value={form.remarks}
            onChange={set("remarks")}
          />
        </label>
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
          {busy ? "Saving…" : "Save salary"}
        </Button>
      </footer>
    </form>
  );
}
