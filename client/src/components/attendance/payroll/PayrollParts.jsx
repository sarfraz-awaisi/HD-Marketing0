import { useState } from "react";
import { Button, ErrorBox, Modal } from "../../common/UI";
import { ITEM_STATUS, RULE_LABELS, rupees } from "../../../lib/payroll";
import { fullDayLabel } from "../../../lib/calendar";
// Small pieces shared by the payroll screens (update 105).

export function Money({ value, strong = false }) {
  const text = rupees(value);
  return strong ? (
    <strong className="pay-money">{text}</strong>
  ) : (
    <span className="pay-money">{text}</span>
  );
}

export function Provisional({ show }) {
  if (!show) return null;
  return (
    <span className="pay-chip provisional" title="The month is not over">
      Provisional
    </span>
  );
}

// The calculation's issues: blocking ones first, each in plain words.
export function IssueList({ issues = [] }) {
  const list = [...issues]
    .filter((i) => i.code !== "provisional")
    .sort((a, b) => Number(b.blocking) - Number(a.blocking));
  if (!list.length) return null;
  return (
    <ul className="pay-issues">
      {list.map((issue) => (
        <li key={issue.code} className={issue.blocking ? "blocking" : ""}>
          <strong>{issue.blocking ? "Resolve first" : "Note"}</strong>{" "}
          {issue.label}
        </li>
      ))}
    </ul>
  );
}

// Each amount and why: the explainable trail of one month's pay.
export function ItemsTable({ items = [], actions }) {
  if (!items.length) return <p className="field-hint">Nothing this month.</p>;
  return (
    <div className="table-wrap">
      <table className="pay-items">
        <thead>
          <tr>
            <th>Day</th>
            <th>Item</th>
            <th>Status</th>
            <th className="num">Amount</th>
            {actions && <th aria-label="Actions" />}
          </tr>
        </thead>
        <tbody>
          {items.map((item, n) => (
            <tr
              key={`${item.rule}-${item.day || item.id || n}-${n}`}
              className={`kind-${item.kind} status-${item.status}`}
            >
              <td>{item.day ? fullDayLabel(item.day) : "—"}</td>
              <td>
                <strong>{item.label || RULE_LABELS[item.rule]}</strong>
                {item.detail && <small>{item.detail}</small>}
              </td>
              <td>
                <span className={`pay-chip status-${item.status}`}>
                  {ITEM_STATUS[item.status] || item.status}
                </span>
              </td>
              <td className="num">
                {item.amount === null && item.status !== "needs_divisor" ? (
                  <span className="field-hint">Not shown</span>
                ) : item.kind === "deduction" && Number(item.amount) > 0 ? (
                  <>−{rupees(item.amount)}</>
                ) : (
                  rupees(item.amount)
                )}
              </td>
              {actions && <td>{actions(item)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// A reason (and, where asked, a reference) before a change that is kept in
// payroll history.
export function ReasonDialog({
  title,
  intro,
  confirm = "Save",
  withReference = false,
  referenceRequired = false,
  onSubmit,
  onClose,
}) {
  const [reason, setReason] = useState(""),
    [reference, setReference] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (reason.trim().length < 3) return setError("Give a reason.");
    if (referenceRequired && reference.trim().length < 2)
      return setError("Enter the approval reference.");
    setBusy(true);
    setError("");
    try {
      await onSubmit({
        reason: reason.trim(),
        ...(reference.trim() ? { reference: reference.trim() } : {}),
      });
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }
  return (
    <Modal title={title} onClose={() => !busy && onClose()}>
      <form onSubmit={submit} className="pay-form">
        {intro && <p>{intro}</p>}
        <fieldset disabled={busy}>
          <label>
            Reason
            <textarea
              required
              maxLength={300}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          {withReference && (
            <label>
              Approval reference{referenceRequired ? "" : " (optional)"}
              <input
                maxLength={80}
                value={reference}
                required={referenceRequired}
                onChange={(e) => setReference(e.target.value)}
              />
            </label>
          )}
        </fieldset>
        <ErrorBox error={error} />
        <footer className="review-buttons">
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? "Saving…" : confirm}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
