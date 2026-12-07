import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, date } from "../../lib/api";
import { Button, ErrorBox, Loader, Table, useToast } from "../common/UI";
// Update 100: who can receive leads automatically now (Auto Assignment and
// Auto Shuffle), in plain words, and administrators' time-limited
// exceptions: Activate (a new hire or someone back: counts as active) and
// Hold (receives nothing). Nobody is deactivated here; the server checks
// every request again and records each one in the audit log.
const n = (v) => Number(v ?? 0).toLocaleString("en-US");
// One reason, with the numbers behind it when they are known.
export function receivingText(code, f = {}, caps = {}) {
  switch (code) {
    case "disabled":
      return "Account disabled";
    case "leave":
      return "On approved leave";
    case "day_off":
      return f.schedule_conflict
        ? "Not a working day in their shift, but they saved call outcomes on days the shift marks off: check their shift"
        : "Not a working day in their shift";
    case "hold":
      return `Held by an administrator${f.exception_until ? ` until ${date(f.exception_until)}` : ""}`;
    case "no_history":
      return "No lead work to judge yet: activate them to start";
    case "inactive":
      return f.window_days != null
        ? `Saved call outcomes on ${f.active_days} of their last ${f.window_days} working days with leads (needs ${f.required_days})`
        : "Not enough saved call outcomes on recent working days";
    case "not_recent":
      return "No saved call outcome or check-in today or on their previous working day";
    case "uncalled_cap":
      return caps.uncalled_cap
        ? `${n(f.uncalled)} leads not called yet (limit ${n(caps.uncalled_cap)})`
        : "Too many leads not called yet";
    case "open_cap":
      return caps.open_cap
        ? `${n(f.open_leads)} open leads (limit ${n(caps.open_cap)})`
        : "Too many open leads";
    case "daily_cap":
      return caps.daily_cap
        ? `${n(f.received_today)} leads received today (limit ${n(caps.daily_cap)})`
        : "Daily limit reached";
    default:
      return code;
  }
}
// "Can receive", or "Not now" with each reason.
export function ReceivingStatus({ ok, reasons = [], facts, caps, extra }) {
  if (ok)
    return (
      <span>
        <span className="badge won">Can receive</span>
        {extra ? <small> {extra}</small> : null}
        {facts?.exception === "activate" ||
        facts?.exception_kind === "activate" ? (
          <small> (activated until {date(facts.exception_until)})</small>
        ) : facts?.new_hire && !facts?.window_days ? (
          <small> (new hire: first leads)</small>
        ) : null}
      </span>
    );
  return (
    <span className="receiving-reasons">
      <span className="badge warning">Not now</span>
      <ul>
        {reasons.map((r) => (
          <li key={r}>{receivingText(r, facts, caps)}</li>
        ))}
      </ul>
    </span>
  );
}

// Assign to agents with the receiving limits on: one chosen agent who
// cannot take their share now, and why.
export function receivingRefusalText(r, caps = {}) {
  const name = r.name || "An agent";
  const why = (r.reasons || []).map((code) => {
    const text = receivingText(code, r, caps);
    return text.charAt(0).toLowerCase() + text.slice(1);
  });
  return why.length
    ? `${name} cannot receive leads now: ${why.join("; ")}.`
    : `${name} can take ${n(r.room)} more lead${Number(r.room) === 1 ? "" : "s"} now, not ${n(r.count)}.`;
}
// The preview's refusals (update 100): nothing can be assigned until they
// are gone.
export function ReceivingRefusals({ receiving }) {
  const refused = receiving?.refused || [];
  if (!refused.length) return null;
  return (
    <div role="alert" className="error receiving-refusals">
      <p>
        The receiving limits are on, and these agents cannot take their share
        now:
      </p>
      <ul>
        {refused.map((r) => (
          <li key={r.agent_id}>{receivingRefusalText(r, receiving.caps)}</li>
        ))}
      </ul>
      <p>
        Choose other agents or fewer leads. An administrator can activate an
        agent in Auto Assign Settings, Receiving eligibility and exceptions.
      </p>
    </div>
  );
}

const purposeLabels = {
  assign: "Auto Assignment",
  shuffle: "Auto Shuffle",
  both: "Both",
};
// A closed section that loads the list only once it is opened.
export function ReceivingSection({ className }) {
  const [shown, setShown] = useState(false);
  return (
    <details
      className={className}
      onToggle={(e) => e.currentTarget.open && setShown(true)}
    >
      <summary>Receiving eligibility and exceptions</summary>
      {shown && <ReceivingEligibility />}
    </details>
  );
}
const empty = { kind: "activate", purpose: "assign", days: "3", reason: "" };

export default function ReceivingEligibility() {
  const toast = useToast(),
    qc = useQueryClient();
  const list = useQuery({
    queryKey: ["receiving"],
    queryFn: ({ signal }) => api("/leads/receiving", { signal }),
    refetchInterval: 60000,
  });
  const [open, setOpen] = useState(null),
    [form, setForm] = useState(empty),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const l = list.data;
  if (!l?.agents || !l?.exceptions || !l?.policy)
    return (
      <>
        <ErrorBox error={list.error} />
        {!list.error && <Loader />}
      </>
    );
  const exceptions = new Map();
  for (const e of l.exceptions)
    exceptions.set(e.agent_id, [...(exceptions.get(e.agent_id) || []), e]);
  const reasonOk =
    form.reason.trim().length >= 5 && form.reason.trim().length <= 300;
  const daysOk =
    /^\d+$/.test(form.days) &&
    Number(form.days) >= 1 &&
    Number(form.days) <= 14;
  async function send(path, body, message) {
    setBusy(true);
    setError("");
    try {
      const result = await api(path, { method: "POST", body });
      qc.setQueryData(["receiving"], result);
      await qc.invalidateQueries({ queryKey: ["auto-assign"] });
      toast(message);
      setOpen(null);
      setForm(empty);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const save = (agent) =>
    send(
      "/leads/receiving/exceptions",
      {
        agent_id: agent.agent_id,
        kind: form.kind,
        purpose: form.purpose,
        days: Number(form.days),
        reason: form.reason.trim(),
      },
      form.kind === "hold" ? `${agent.name} held` : `${agent.name} activated`,
    );
  return (
    <section className="receiving" aria-label="Receiving eligibility">
      <p className="field-hint">
        Auto Assignment: saved call outcomes on{" "}
        {l.policy.assign.min_active_days} of an agent&apos;s last{" "}
        {l.policy.assign.window_days} working days with leads, and a saved
        outcome or check-in today or on their previous working day. New hires
        (joined in the last {l.policy.assign.new_hire_days} days) can receive
        first leads. Auto Shuffle: the same, with a full record (
        {l.policy.shuffle.min_active_days} of {l.policy.shuffle.window_days})
        and no new-hire rule. Leave, shifts and holidays are respected; nobody
        is deactivated here.{" "}
        {l.capacity?.protection
          ? "The receiving limits are on: the Auto Assignment column also applies when an administrator or a Team Lead assigns a lead."
          : "The receiving limits are off: only Auto Shuffle's dry run uses this list until they are switched on in Auto Assign Settings."}
      </p>
      <ErrorBox error={error} />
      <Table
        columns={[
          {
            key: "name",
            label: "Agent",
            render: (a) => (
              <span>
                {a.name}
                {a.uid ? <small> UID {a.uid}</small> : null}
                {a.team ? <small> · {a.team}</small> : null}
              </span>
            ),
          },
          {
            key: "assign",
            label: "Auto Assignment",
            render: (a) => (
              <>
                <ReceivingStatus
                  ok={a.assign.eligible}
                  reasons={a.assign.reasons}
                  facts={a.assign}
                />
                {!a.in_auto_assign && (
                  <small className="lead-muted">
                    {" "}
                    Not in the Auto Assignment agents.
                  </small>
                )}
              </>
            ),
          },
          {
            key: "shuffle",
            label: "Auto Shuffle",
            render: (a) => (
              <ReceivingStatus
                ok={a.shuffle.eligible}
                reasons={a.shuffle.reasons}
                facts={a.shuffle}
              />
            ),
          },
          {
            key: "work",
            label: "Recent work",
            render: (a) => (
              <small>
                {a.assign.last_active_day
                  ? `Last saved outcome ${a.assign.last_active_day}`
                  : "No saved outcome recently"}
                {" · "}
                {n(a.load.uncalled)} not called · {n(a.load.open_leads)} open ·{" "}
                {n(a.load.received_today)} today
              </small>
            ),
          },
          {
            key: "actions",
            label: "Exception",
            render: (a) => {
              const current = exceptions.get(a.agent_id) || [];
              return (
                <div className="receiving-actions">
                  {current.map((e) => (
                    <p key={e.id}>
                      <span
                        className={`badge ${e.kind === "hold" ? "warning" : "won"}`}
                      >
                        {e.kind === "hold" ? "Held" : "Activated"}
                      </span>{" "}
                      {purposeLabels[e.purpose]} until {date(e.expires_at)}:{" "}
                      {e.reason}
                      {e.created_by_name ? ` (${e.created_by_name})` : ""}{" "}
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={busy}
                        aria-label={`End the exception for ${a.name}`}
                        onClick={() =>
                          send(
                            `/leads/receiving/exceptions/${e.id}/end`,
                            {},
                            "Exception ended",
                          )
                        }
                      >
                        End
                      </Button>
                    </p>
                  ))}
                  {open === a.agent_id ? (
                    <form
                      className="receiving-form"
                      noValidate
                      onSubmit={(ev) => {
                        ev.preventDefault();
                        if (reasonOk && daysOk) save(a);
                      }}
                    >
                      <label>
                        Exception
                        <select
                          value={form.kind}
                          disabled={busy}
                          onChange={(e) =>
                            setForm({ ...form, kind: e.target.value })
                          }
                        >
                          <option value="activate">
                            Activate (counts as active)
                          </option>
                          <option value="hold">Hold (receives nothing)</option>
                        </select>
                      </label>
                      <label>
                        For
                        <select
                          value={form.purpose}
                          disabled={busy}
                          onChange={(e) =>
                            setForm({ ...form, purpose: e.target.value })
                          }
                        >
                          <option value="assign">Auto Assignment</option>
                          <option value="shuffle">Auto Shuffle</option>
                          <option value="both">Both</option>
                        </select>
                      </label>
                      <label>
                        Days (1 to 14)
                        <input
                          type="number"
                          min="1"
                          max="14"
                          step="1"
                          value={form.days}
                          disabled={busy}
                          onChange={(e) =>
                            setForm({ ...form, days: e.target.value })
                          }
                        />
                      </label>
                      <label>
                        Reason
                        <input
                          type="text"
                          maxLength={300}
                          placeholder="For example: new hire, first week"
                          value={form.reason}
                          disabled={busy}
                          onChange={(e) =>
                            setForm({ ...form, reason: e.target.value })
                          }
                        />
                      </label>
                      {(!reasonOk || !daysOk) && (
                        <small className="field-hint">
                          Give a reason (5 to 300 characters) and 1 to 14 days.
                        </small>
                      )}
                      <small className="field-hint">
                        An exception never passes leave, a shift&apos;s day off,
                        a disabled account, the limits, Do Not Contact or team
                        boundaries.
                      </small>
                      <span>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={busy}
                          onClick={() => setOpen(null)}
                        >
                          Back
                        </Button>
                        <Button
                          type="submit"
                          disabled={busy || !reasonOk || !daysOk}
                        >
                          {busy ? "Saving…" : "Save exception"}
                        </Button>
                      </span>
                    </form>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busy}
                      aria-label={`Add an exception for ${a.name}`}
                      onClick={() => {
                        setError("");
                        setForm(empty);
                        setOpen(a.agent_id);
                      }}
                    >
                      Activate or hold…
                    </Button>
                  )}
                </div>
              );
            },
          },
        ]}
        rows={l.agents.map((a) => ({ ...a, id: a.agent_id }))}
        empty="No active agents."
      />
    </section>
  );
}
