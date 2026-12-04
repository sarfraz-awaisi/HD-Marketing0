import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck, ShieldAlert, Ban } from "lucide-react";
import { api, date } from "../../lib/api";
import { invalidateWorkspace } from "../../lib/invalidateWorkspace";
import {
  categoryLabel,
  followUpEvents,
  followUpReasons,
  protectionFlags,
  protectionPromise,
  protectionStateShort,
  protectionStates,
} from "../../lib/protection";
import { Button, ErrorBox, Loader, Modal, useToast } from "../common/UI";
// Update 095: a lead's protection in the Lead pipeline, the "Add to My Lead
// Pipeline" step after a call, the lead page's safeguards, and Do Not
// Contact. The database decides every one of these; the screens only ask.

// A protected lead's state, short or in full.
export function ProtectionBadge({ protection, full = false }) {
  if (!protection) return null;
  const state = protection.state || "active";
  const Icon = state === "active" ? ShieldCheck : ShieldAlert;
  return (
    <span className={`protection-badge ${state}`}>
      <Icon size={14} aria-hidden="true" />
      {full ? protectionStates[state] : protectionStateShort[state]}
    </span>
  );
}
export function DoNotContactBadge() {
  return (
    <span className="protection-badge dnc">
      <Ban size={14} aria-hidden="true" />
      Do Not Contact
    </span>
  );
}
// What the monitoring noticed, as a short list.
export function ProtectionFlags({ protection }) {
  const flags = protection?.flags || [];
  if (!flags.length) return null;
  return (
    <ul className="protection-flags">
      {flags.map((flag) => (
        <li key={flag}>{protectionFlags[flag] || flag}</li>
      ))}
    </ul>
  );
}
// The agent adds their lead to My Lead Pipeline, with an optional note
// (saved as their lead note even when the lead cannot be added yet).
export function ProtectPrompt({ lead, outcome, onDone, onSkip }) {
  const [note, setNote] = useState(""),
    [busy, setBusy] = useState(false),
    [refusal, setRefusal] = useState(null);
  async function add() {
    setBusy(true);
    setRefusal(null);
    try {
      const result = await api(`/leads/${lead.id}/protect`, {
        method: "POST",
        body: note.trim() ? { note: note.trim() } : {},
      });
      onDone(result);
    } catch (e) {
      setRefusal({
        message: e.message,
        // The database saves the note before it checks the evidence.
        noteSaved: e.status === 422 && !!note.trim(),
      });
      if (e.status === 422 && note.trim()) setNote("");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="protect-prompt"
      role="group"
      aria-label="Add to My Lead Pipeline"
    >
      <h3>
        <ShieldCheck size={18} aria-hidden="true" /> Add to My Lead Pipeline?
      </h3>
      {outcome && (
        <p className="field-hint">
          You marked this conversation <b>{outcome}</b>.
        </p>
      )}
      <p>{protectionPromise}</p>
      <label>
        Note about what the customer wants (optional)
        <textarea
          aria-label="Pipeline note"
          rows="3"
          maxLength={2000}
          value={note}
          disabled={busy}
          onChange={(e) => setNote(e.target.value)}
          placeholder="For example: wants a 5 marla plot in Bahria, will visit on Saturday"
        />
      </label>
      {refusal && (
        <div role="alert" className="error">
          {refusal.message}
          {refusal.noteSaved && " Your note was saved on the lead."}
        </div>
      )}
      <footer className="actions">
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={onSkip}
        >
          Not now
        </Button>
        <Button type="button" disabled={busy} onClick={add}>
          {busy ? "Adding…" : "Add to My Lead Pipeline"}
        </Button>
      </footer>
    </div>
  );
}
// A lead's safeguards on its page: its protection (with Add or Take out
// for the agent) and Do Not Contact (recorded by the agent or an
// administrator; cleared only by an administrator, under Protected leads).
export function LeadSafeguards({ lead, role }) {
  const qc = useQueryClient(),
    toast = useToast();
  const [dialog, setDialog] = useState("");
  const q = useQuery({
    queryKey: ["lead-safeguards", lead.id],
    queryFn: ({ signal }) => api(`/leads/${lead.id}/safeguards`, { signal }),
  });
  const done = (message) => {
    setDialog("");
    qc.invalidateQueries({ queryKey: ["lead-safeguards", lead.id] });
    invalidateWorkspace(qc);
    toast(message);
  };
  // Before update 095 the panel stays away rather than showing an error.
  if (q.error?.status === 503) return null;
  const data = q.data;
  const p = data?.protection;
  return (
    <section
      className="panel lead-safeguards"
      aria-label="Lead pipeline and contact"
    >
      <div className="panel-heading">
        <h2>Lead pipeline &amp; contact</h2>
      </div>
      <ErrorBox error={q.error} />
      {q.isPending ? (
        <Loader rows={2} />
      ) : q.error ? null : (
        <>
          {data.contact_block && (
            <div className="dnc-notice" role="note">
              <DoNotContactBadge />
              <p>
                The customer asked not to be contacted:{" "}
                <q>{data.contact_block.reason}</q> (recorded by{" "}
                {data.contact_block.created_by_name || "a former user"},{" "}
                {date(data.contact_block.created_at)}). The number is hidden and
                calls cannot be logged.
                {role === "admin" &&
                  " An administrator can clear it under Leads → Protected leads → Do Not Contact."}
              </p>
            </div>
          )}
          {p ? (
            <div className="protection-summary">
              <ProtectionBadge protection={p} full />
              <dl>
                <dt>Category</dt>
                <dd>{categoryLabel(p.category)}</dd>
                <dt>Protected since</dt>
                <dd>{date(p.protected_at)}</dd>
                <dt>Last activity</dt>
                <dd>
                  {date(p.last_activity_at)} ({p.inactive_days} working day
                  {p.inactive_days === 1 ? "" : "s"} ago)
                </dd>
                {p.followup_due_at && (
                  <>
                    <dt>Next follow-up</dt>
                    <dd>
                      {date(p.followup_due_at)}
                      {p.followup_overdue_days > 0 &&
                        ` · overdue ${p.followup_overdue_days} working day${p.followup_overdue_days === 1 ? "" : "s"}`}
                    </dd>
                  </>
                )}
                {p.review_after && (
                  <>
                    <dt>Next review</dt>
                    <dd>{date(p.review_after)}</dd>
                  </>
                )}
              </dl>
              <ProtectionFlags protection={p} />
              {p.state === "attention" && role === "agent" && (
                <p className="field-hint">
                  Call the customer or update the follow-up. After 14 working
                  days without activity an administrator reviews the lead; it
                  stays yours while protected.
                </p>
              )}
              {role === "agent" && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setDialog("unprotect")}
                >
                  Take out of my pipeline
                </Button>
              )}
            </div>
          ) : (
            !data.contact_block && (
              <div className="protection-summary">
                <p>Not in a protected Lead pipeline.</p>
                {role === "agent" && data.can_protect?.ok && (
                  <Button type="button" onClick={() => setDialog("protect")}>
                    <ShieldCheck size={15} aria-hidden="true" /> Add to My Lead
                    Pipeline
                  </Button>
                )}
                {role === "agent" &&
                  data.can_protect &&
                  !data.can_protect.ok && (
                    <p className="field-hint">{data.can_protect.reason}</p>
                  )}
              </div>
            )
          )}
          {!data.contact_block && (
            <Button
              type="button"
              variant="secondary"
              className="dnc-button"
              onClick={() => setDialog("dnc")}
            >
              <Ban size={15} aria-hidden="true" /> Customer asked not to be
              contacted
            </Button>
          )}
        </>
      )}
      {dialog === "protect" && (
        <Modal title="Add to My Lead Pipeline" onClose={() => setDialog("")}>
          <ProtectPrompt
            lead={lead}
            onSkip={() => setDialog("")}
            onDone={() => done("Added to My Lead Pipeline")}
          />
        </Modal>
      )}
      {dialog === "unprotect" && (
        <ReasonDialog
          title="Take out of my pipeline"
          intro="The lead stays assigned to you, but it is no longer protected."
          label="Reason (optional)"
          min={0}
          max={500}
          submit="Take out"
          onClose={() => setDialog("")}
          onSubmit={async (reason) => {
            await api(`/leads/${lead.id}/unprotect`, {
              method: "POST",
              body: reason ? { reason } : {},
            });
            done("Taken out of your pipeline");
          }}
        />
      )}
      {dialog === "dnc" && (
        <ReasonDialog
          title="Do Not Contact"
          intro="Record that the customer asked not to be contacted. The number is hidden from everyone, no one can log a call to it, and the lead is not given to an agent again. Only an administrator can clear it. Use Not interested for a customer who simply is not buying."
          label="What the customer asked"
          min={5}
          max={500}
          submit="Record Do Not Contact"
          danger
          onClose={() => setDialog("")}
          onSubmit={async (reason) => {
            await api(`/leads/${lead.id}/do-not-contact`, {
              method: "POST",
              body: { reason },
            });
            done("Do Not Contact recorded");
          }}
        />
      )}
    </section>
  );
}
// A dialog asking for a reason before an action.
export function ReasonDialog({
  title,
  intro,
  label,
  min,
  max,
  submit,
  danger = false,
  onClose,
  onSubmit,
  children,
  ready = true,
}) {
  const [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const length = reason.trim().length;
  return (
    <Modal title={title} onClose={() => !busy && onClose()}>
      <form
        className="reason-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            await onSubmit(reason.trim());
          } catch (err) {
            setError(err.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {intro && <p>{intro}</p>}
        {children}
        <label>
          {label}
          <textarea
            aria-label={label}
            rows="3"
            maxLength={max}
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        {min > 0 && (
          <p className="field-hint">
            {min} to {max} characters.
          </p>
        )}
        <ErrorBox error={error} />
        <footer className="actions">
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant={danger ? "danger" : ""}
            disabled={busy || !ready || length < min || length > max}
          >
            {submit}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
// A follow-up's history: every time change, with who, when and why.
export function FollowUpHistory({ id }) {
  const q = useQuery({
    queryKey: ["followup-history", id],
    queryFn: ({ signal }) => api(`/followups/${id}/history`, { signal }),
  });
  if (q.error?.status === 503) return null;
  const events = Array.isArray(q.data?.events) ? q.data.events : [];
  return (
    <div className="followup-history">
      <h3>History</h3>
      <ErrorBox error={q.error} />
      {q.isPending ? (
        <Loader rows={2} />
      ) : q.error ? null : !events.length ? (
        <p className="field-hint">No changes recorded yet.</p>
      ) : (
        <ol>
          {events.map((event, i) => (
            <li key={i}>
              <b>{followUpEvents[event.event] || event.event}</b>{" "}
              <small>
                {date(event.at)} · {event.actor_name}
                {event.reason &&
                  event.event !== "created" &&
                  ` · ${followUpReasons[event.reason] || event.reason}`}
                {/* A customer request counts only with an answered call
                    in the 24 hours before the change. */}
                {event.reason === "customer_requested" &&
                  !event.customer_contact_at &&
                  " (no answered call in the 24 hours before)"}
              </small>
              {event.old_due_at &&
                event.new_due_at &&
                event.old_due_at !== event.new_due_at && (
                  <small>
                    {date(event.old_due_at)} → {date(event.new_due_at)}
                  </small>
                )}
              {event.old_status &&
                event.new_status &&
                event.old_status !== event.new_status && (
                  <small>
                    {event.old_status} → {event.new_status}
                  </small>
                )}
              {event.note && <small>“{event.note}”</small>}
            </li>
          ))}
        </ol>
      )}
      {q.data?.postponements > 0 && (
        <p className="field-hint">
          Postponed {q.data.postponements} time
          {q.data.postponements === 1 ? "" : "s"} without a recorded customer
          request. Postponing does not reset the inactivity count.
        </p>
      )}
    </div>
  );
}
