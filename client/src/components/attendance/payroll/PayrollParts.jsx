import { cloneElement, useId, useState } from "react";
import { Button, ErrorBox, Modal } from "../../common/UI";
import { ITEM_STATUS, RULE_LABELS, rupees } from "../../../lib/payroll";
import { fullDayLabel } from "../../../lib/calendar";
// Small pieces shared by the payroll screens (update 105).

// One labelled control: the label above, an optional unit inside the box
// (prefix "Rs", suffix "min"…, hidden from screen readers, so put the unit
// in the label's words too), and an optional hint read as its description.
export function Field({
  label,
  hint,
  prefix,
  suffix,
  className = "",
  children,
}) {
  const id = useId(),
    hintId = useId();
  return (
    <div className={`pay-field ${className}`}>
      <label htmlFor={id} className="pay-field__label">
        {label}
      </label>
      <div
        className={`pay-input${prefix ? " has-prefix" : ""}${suffix ? " has-suffix" : ""}`}
        style={suffix ? { "--suffix-ch": String(suffix).length } : undefined}
      >
        {prefix && (
          <span className="pay-input__affix" aria-hidden="true">
            {prefix}
          </span>
        )}
        {cloneElement(children, {
          id,
          "aria-describedby": hint ? hintId : undefined,
        })}
        {suffix && (
          <span className="pay-input__affix suffix" aria-hidden="true">
            {suffix}
          </span>
        )}
      </div>
      {hint && (
        <small id={hintId} className="pay-field__hint">
          {hint}
        </small>
      )}
    </div>
  );
}

// An on/off setting with its explanation. Still a checkbox underneath, so
// forms, keyboards and screen readers treat it as one.
export function Switch({
  checked,
  onChange,
  label,
  description,
  className = "",
}) {
  const labelId = useId(),
    descriptionId = useId();
  return (
    <label className={`pay-switch ${checked ? "is-on" : ""} ${className}`}>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        aria-labelledby={labelId}
        aria-describedby={description ? descriptionId : undefined}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="pay-switch__text">
        <span id={labelId} className="pay-switch__label">
          {label}
        </span>
        {description && <small id={descriptionId}>{description}</small>}
      </span>
    </label>
  );
}

// A titled card inside a form: icon, title, one line of explanation, an
// optional status chip on the right, then its fields.
export function FormSection({
  icon: Icon,
  title,
  description,
  status,
  off = false,
  children,
}) {
  const titleId = useId();
  return (
    <section
      className={`pay-section${off ? " is-off" : ""}`}
      aria-labelledby={titleId}
    >
      <header className="pay-section__head">
        {Icon && (
          <span className="pay-section__icon" aria-hidden="true">
            <Icon size={18} strokeWidth={1.8} />
          </span>
        )}
        <div className="pay-section__titles">
          <h3 id={titleId}>{title}</h3>
          {description && <p>{description}</p>}
        </div>
        {status}
      </header>
      <div className="pay-section__body">{children}</div>
    </section>
  );
}

// On / Off chip for a rule's section header.
export function RuleState({ on, label = on ? "On" : "Off" }) {
  return <span className={`pay-state ${on ? "on" : "off"}`}>{label}</span>;
}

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
    <Modal
      title={title}
      subtitle={intro}
      onClose={() => !busy && onClose()}
      className="pay-sheet pay-sheet--sm"
    >
      <form onSubmit={submit} className="pay-form">
        <fieldset disabled={busy} className="pay-sheet-body pay-stack">
          <Field
            label="Reason"
            hint="Kept in payroll history with your name and the time."
          >
            <textarea
              required
              maxLength={300}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
          {withReference && (
            <Field
              label={`Approval reference${referenceRequired ? "" : " (optional)"}`}
            >
              <input
                maxLength={80}
                value={reference}
                required={referenceRequired}
                onChange={(e) => setReference(e.target.value)}
              />
            </Field>
          )}
        </fieldset>
        <SheetFooter
          error={error}
          busy={busy}
          onCancel={onClose}
          submit={confirm}
        />
      </form>
    </Modal>
  );
}

// The sticky footer of a payroll dialog: an optional note on the left, any
// error above the buttons, Cancel and the main action on the right.
export function SheetFooter({
  error,
  busy,
  onCancel,
  submit,
  busyText = "Saving…",
  note,
  cancelText = "Cancel",
}) {
  return (
    <footer className="pay-sheet-footer">
      <ErrorBox error={error} />
      <div className="pay-sheet-footer__row">
        {note ? <p className="pay-sheet-footer__note">{note}</p> : <span />}
        <div className="pay-sheet-footer__actions">
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelText}
          </Button>
          <Button
            type="submit"
            disabled={busy}
            className={busy ? "is-busy" : ""}
            aria-busy={busy || undefined}
          >
            {busy ? busyText : submit}
          </Button>
        </div>
      </div>
    </footer>
  );
}
