import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, date } from "../../lib/api";
import { formatLeadNo } from "../../lib/formatLeadNo";
import { lostReasonFor, lostReasons, ruleLabels } from "../../lib/autoShuffle";
import { ClipboardCheck, History, Play } from "lucide-react";
import { ShuffleCard } from "./AutoShuffleUI";
import {
  Button,
  ErrorBox,
  Loader,
  Pagination,
  Table,
  useToast,
} from "../common/UI";
// Update 101: Auto Shuffle Live. The runs (each working morning, or Run now)
// with every move and Undo within 48 hours, and administrators' decisions on
// the review list. The database decides what moves (the dry run's plan).

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const day = (d) =>
  d
    ? new Intl.DateTimeFormat("en-GB", {
        weekday: "short",
        day: "numeric",
        month: "short",
        timeZone: "UTC",
      }).format(new Date(d + "T12:00:00Z"))
    : "—";
const runResult = (r) =>
  r.status === "failed"
    ? `Not run: ${r.reason}`
    : r.status === "missed"
      ? `Missed: ${r.reason}`
      : r.status === "nothing"
      ? "Nothing to move"
      : r.status === "skipped"
        ? `${plural(r.planned, "lead")} planned, none could move`
        : `Moved ${r.moved} of ${r.planned} planned` +
          (r.skipped ? ` · ${r.skipped} skipped` : "") +
          (r.reason ? ` · ${r.reason}` : "");
const undoText = (r) =>
  r.undone_at
    ? `Undone ${date(r.undone_at)} by ${r.undone_by || "an administrator"}: ` +
      `${r.undo_summary?.undone ?? 0} back, ${r.undo_summary?.kept ?? 0} kept`
    : "";
// The follow-up handed over with a lead (update 101): one in place of the
// earlier agent's pending follow-ups, which stay cancelled in history.
const handedOver = (f) =>
  f?.followup_id
    ? ` · follow-up handed over (${f.missed ? "overdue: call by " : "due "}${date(f.due_at)})`
    : "";
const moveResult = (m) =>
  m.status === "undone"
    ? "Moved back" + handedOver(m.followup?.undo)
    : m.status === "skipped"
      ? `Not moved: ${m.note}`
      : m.note
        ? `Moved · ${m.note}`
        : "Moved" + handedOver(m.followup);

export function LiveRuns({ live }) {
  const client = useQueryClient();
  const toast = useToast();
  const [page, setPage] = useState(1);
  const [shown, setShown] = useState(null);
  const [confirming, setConfirming] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const runs = useQuery({
    queryKey: ["auto-shuffle-runs", page],
    queryFn: ({ signal }) => api(`/auto-shuffle/runs?page=${page}`, { signal }),
  });
  if (runs.error) return <ErrorBox error={runs.error} />;
  if (runs.isPending) return <Loader />;
  const d = runs.data;
  if (!live && !d.total) return null;
  const latest = page === 1 ? d.runs[0] : null;
  function refresh() {
    client.invalidateQueries({ queryKey: ["auto-shuffle-runs"] });
    client.invalidateQueries({ queryKey: ["auto-shuffle-run"] });
    client.invalidateQueries({ queryKey: ["auto-shuffle-preview"] });
  }
  async function act(fn) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
      setConfirming(null);
      refresh();
    }
  }
  const runNow = () =>
    act(async () => {
      const r = await api("/auto-shuffle/run", { method: "POST" });
      toast(
        r.moved
          ? `${plural(r.moved, "lead")} moved` +
              (r.skipped ? `, ${r.skipped} skipped (see why).` : ".")
          : r.status === "skipped"
            ? "No lead could move now (see why)."
            : "Nothing to move now.",
      );
      if (r.runs?.length) setShown(r.runs[0]);
    });
  const undo = (id) =>
    act(async () => {
      const u = await api(`/auto-shuffle/runs/${id}/undo`, { method: "POST" });
      toast(
        `${plural(u.undone, "lead")} moved back` +
          (u.kept ? `; ${u.kept} kept with the new agent (see why).` : "."),
      );
      setShown(id);
    });
  return (
    <ShuffleCard
      label="Live runs"
      className="shuffle-runs"
      title="Live runs"
      subtitle="Every run with each lead it moved. A run can be undone for 48 hours."
      icon={History}
      aside={
        live &&
        confirming !== "run" && (
          <Button
            type="button"
            onClick={() => setConfirming("run")}
            disabled={busy}
          >
            <Play aria-hidden="true" />
            Run now
          </Button>
        )
      }
    >
      {live && (
        <p className="pipeline-hint">
          {d.next_run_on
            ? `Next automatic run: ${day(d.next_run_on)} from ${d.run_at} (Pakistan time; started by ${d.run_until} at the latest, or recorded as missed), within the daily limits.`
            : "No CRM work day in the next month: no automatic run is planned."}{" "}
          {d.run_now_until &&
            `Run now works on CRM work days until ${d.run_now_until}, so the receiving agents can make the first calls the same day.`}
        </p>
      )}
      {live && latest && ["failed", "missed"].includes(latest.status) && (
        <p className="pipeline-hint lead-later-call" role="alert">
          Latest run {latest.status === "missed" ? "missed" : "failed"} (
          {date(latest.created_at)}): {latest.reason}
        </p>
      )}
      {d.job_last_run_at && (
        <p className="field-hint">
          Background job last checked {date(d.job_last_run_at)}:{" "}
          {d.job_last_status === "failed"
            ? "failed (see the runs below)"
            : "fine"}
          .
        </p>
      )}
      {live && !d.worker_runs_job && (
        <p className="pipeline-hint lead-later-call" role="alert">
          The background worker is not running the Auto Shuffle job
          (autoShuffleLeads), so no automatic run will happen. Use Run now, or
          have the worker set up for it.
        </p>
      )}
      {live && confirming === "run" && (
        <div role="group" aria-label="Confirm Run now" className="shuffle-confirm">
          <p>Move the leads the dry run plans now, to the agents it shows?</p>
          <div className="shuffle-confirm__buttons">
            <Button type="button" onClick={runNow} disabled={busy}>
              Yes, move them now
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setConfirming(null)}
              disabled={busy}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
      {error && <ErrorBox error={error} />}
      <Table
        columns={[
          {
            key: "created_at",
            label: "When",
            render: (r) => date(r.created_at),
          },
          {
            key: "trigger",
            label: "How",
            render: (r) =>
              (r.trigger === "schedule"
                ? "Scheduled"
                : `Run now by ${r.actor || "an administrator"}`) +
              (r.part > 1 ? ` (part ${r.part})` : ""),
          },
          { key: "status", label: "Result", render: runResult },
          { key: "undone_at", label: "Undo", render: undoText },
          {
            key: "actions",
            label: "Actions",
            render: (r) => (
              <div className="shuffle-row-actions">
                {r.planned > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setShown(shown === r.id ? null : r.id)}
                  >
                    {shown === r.id ? "Hide leads" : "Show leads"}
                  </Button>
                )}{" "}
                {r.can_undo &&
                  (confirming === r.id ? (
                    <div className="shuffle-undo-confirm">
                      <span className="field-hint">
                        Each lead goes back only if nothing happened on it
                        since (no call, follow-up, visit, deal or note, and
                        its earlier agent can take it); the others stay with
                        the new agent and are listed with why, for you to
                        check.
                      </span>
                      <div className="shuffle-confirm__buttons">
                        <Button
                          type="button"
                          variant="danger"
                          onClick={() => undo(r.id)}
                          disabled={busy}
                        >
                          Yes, undo this run
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          onClick={() => setConfirming(null)}
                          disabled={busy}
                        >
                          Keep
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => setConfirming(r.id)}
                      disabled={busy}
                    >
                      Undo
                    </Button>
                  ))}
              </div>
            ),
          },
        ]}
        rows={d.runs}
        empty="No run yet."
      />
      <Pagination
        page={page}
        count={d.total}
        limit={d.page_size}
        onPage={setPage}
      />
      {shown && <RunMoves id={shown} />}
    </ShuffleCard>
  );
}

function RunMoves({ id }) {
  const run = useQuery({
    queryKey: ["auto-shuffle-run", id],
    queryFn: ({ signal }) => api(`/auto-shuffle/runs/${id}`, { signal }),
  });
  if (run.error) return <ErrorBox error={run.error} />;
  if (run.isPending) return <Loader />;
  const r = run.data;
  return (
    <section aria-label="Leads of this run" className="shuffle-run-moves">
      <h3>
        Leads of the run of {date(r.created_at)}: {runResult(r)}
      </h3>
      <Table
        columns={[
          {
            key: "lead",
            label: "Lead",
            render: (m) => `${formatLeadNo(m.lead_no)} ${m.name}`,
          },
          {
            key: "rule",
            label: "Rule",
            render: (m) =>
              `${ruleLabels[m.rule] || m.rule} (${m.working_days} working days)`,
          },
          { key: "from", label: "From", render: (m) => m.from?.name },
          { key: "to", label: "To", render: (m) => m.to?.name },
          { key: "status", label: "Result", render: moveResult },
        ]}
        rows={r.moves.map((m) => ({ ...m, id: m.lead_id }))}
        empty="No lead was planned."
      />
    </section>
  );
}

// Decisions on the review list: Close as Lost, Keep with the agent, Move.
// picked: the chosen leads as the list showed them (any page). The
// administrator first sees exactly which leads change and how, then
// confirms; each lead whose agent changed since is not done. The result
// lists every lead done and every lead not done, with why.
const actionWords = {
  close_lost: ["Close as Lost", "closed as Lost"],
  keep: ["Keep with the current agent", "kept with their agents"],
  move: ["Move to another agent", "moved"],
};
export function ReviewActions({ picked, agents, reasonText, onDone }) {
  const toast = useToast();
  const [action, setAction] = useState("close_lost");
  const [lost, setLost] = useState(null);
  const [note, setNote] = useState("");
  const [days, setDays] = useState(7);
  const [reason, setReason] = useState("");
  const [agent, setAgent] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const label = (r) =>
    `${r.lead_no ? formatLeadNo(r.lead_no) : "A lead"}${r.name ? ` ${r.name}` : ""}`;
  const results = result && (
    <section aria-label="Result of the decision" aria-live="polite" className="shuffle-result">
      <h4>
        {plural(result.done, "lead")} {actionWords[result.action][1]}
        {result.not_done.length
          ? `; ${plural(result.not_done.length, "lead")} not done`
          : ""}
      </h4>
      {result.done_leads.length > 0 && (
        <p>Done: {result.done_leads.map(label).join(", ")}</p>
      )}
      {result.not_done.length > 0 && (
        <ul aria-label="Leads not done">
          {result.not_done.map((x) => (
            <li key={x.lead_id}>
              {label(x)}: {x.kind === "failed" ? "failed" : "skipped"} ({x.reason})
            </li>
          ))}
        </ul>
      )}
      <div className="shuffle-confirm__buttons">
        <Button type="button" variant="secondary" onClick={() => setResult(null)}>
          Close this report
        </Button>
      </div>
    </section>
  );
  if (!picked.length) return results || null;
  const lostReason = lost ?? lostReasonFor(picked.map((r) => r.reason));
  const agentName = agents.find((a) => a.id === agent)?.name;
  const ready =
    action === "close_lost"
      ? Boolean(lostReason)
      : action === "keep"
        ? reason.trim().length >= 5
        : Boolean(agent) && reason.trim().length >= 5;
  const byReason = Object.entries(
    picked.reduce((n, r) => {
      const k = reasonText(r);
      return { ...n, [k]: (n[k] || 0) + 1 };
    }, {}),
  );
  function review(e) {
    e.preventDefault();
    setError(null);
    setConfirming(true);
  }
  async function apply() {
    setBusy(true);
    setError(null);
    const lead_ids = picked.map((r) => r.lead_id);
    // The agent the administrator saw with each lead.
    const expected = Object.fromEntries(
      picked.map((r) => [r.lead_id, r.from?.id ?? null]),
    );
    try {
      const body =
        action === "close_lost"
          ? {
              action,
              lead_ids,
              expected,
              lost_reason: lostReason,
              ...(note.trim() && { note: note.trim() }),
            }
          : action === "keep"
            ? {
                action,
                lead_ids,
                expected,
                days: Number(days),
                reason: reason.trim(),
              }
            : { action, lead_ids, expected, agent_id: agent, reason: reason.trim() };
      const r = await api("/auto-shuffle/review", { method: "POST", body });
      const names = Object.fromEntries(picked.map((x) => [x.lead_id, x.name]));
      setResult({
        ...r,
        action,
        done_leads: (r.done_leads || []).map((x) => ({ ...x, name: names[x.lead_id] })),
        not_done: (r.not_done || []).map((x) => ({ ...x, name: names[x.lead_id] })),
      });
      toast(
        `${plural(r.done, "lead")} ${actionWords[action][1]}.` +
          (r.not_done?.length ? ` ${r.not_done.length} not done (see why).` : ""),
      );
      setConfirming(false);
      // A reason given for one decision is never reused for the next.
      setReason("");
      setNote("");
      setLost(null);
      setAgent("");
      onDone();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }
  if (confirming)
    return (
      <section aria-label="Confirm the decision" className="shuffle-confirm is-review">
        <h4>
          {action === "close_lost"
            ? `Close ${plural(picked.length, "lead")} as Lost (${lostReasons[lostReason]})?`
            : action === "keep"
              ? `Keep ${plural(picked.length, "lead")} with their current agents for ${plural(Number(days), "day")}?`
              : `Move ${plural(picked.length, "lead")} to ${agentName}?`}
        </h4>
        <p className="field-hint">
          {action === "close_lost"
            ? "Lost leads leave the agents' working lists. A lead with an open deal, a visit marked scheduled, a follow-up booked ahead or a protection is not closed, and is listed with why."
            : action === "move"
              ? "Each lead's pending follow-ups go to the new agent as one follow-up. A lead with an open deal, a visit marked scheduled or Do Not Contact is not moved, and is listed with why."
              : "Auto Shuffle leaves these leads with their agents until then."}{" "}
          A lead whose agent changed since you chose it is not changed.
        </p>
        {byReason.length > 1 && (
          <p>
            Review reasons:{" "}
            {byReason.map(([k, n]) => `${k} (${n})`).join("; ")}
          </p>
        )}
        <Table
          columns={[
            { key: "lead", label: "Lead", render: label },
            { key: "from", label: "Agent now", render: (r) => r.from?.name || "—" },
            { key: "reason", label: "Review reason", render: reasonText },
          ]}
          rows={picked.map((r) => ({ ...r, id: r.lead_id }))}
          empty="No lead chosen."
        />
        {(action === "keep" || action === "move") && <p>Reason: {reason.trim()}</p>}
        {error && <ErrorBox error={error} />}
        <div className="shuffle-confirm__buttons">
          <Button
            type="button"
            variant={action === "close_lost" ? "danger" : undefined}
            onClick={apply}
            disabled={busy}
          >
            Yes, {actionWords[action][0].toLowerCase()}: {plural(picked.length, "lead")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setConfirming(false)}
            disabled={busy}
          >
            Back
          </Button>
        </div>
      </section>
    );
  return (
    <>
      {results}
      <form
        className="shuffle-review-form"
        onSubmit={review}
        aria-label="Decide on the selected leads"
      >
        <p role="status" className="shuffle-review-form__count">
          <ClipboardCheck aria-hidden="true" />
          {plural(picked.length, "lead")} selected
        </p>
        <div className="shuffle-review-form__fields">
        <label>
          Decision
          <select
            value={action}
            onChange={(e) => setAction(e.target.value)}
            disabled={busy}
          >
            <option value="close_lost">Close as Lost</option>
            <option value="keep">Keep with the current agent</option>
            <option value="move">Move to another agent</option>
          </select>
        </label>
        {action === "close_lost" && (
          <>
            <label>
              Lost reason
              <select
                value={lostReason}
                onChange={(e) => setLost(e.target.value)}
                disabled={busy}
                required
              >
                <option value="">Choose a lost reason</option>
                {Object.entries(lostReasons).map(([k, text]) => (
                  <option key={k} value={k}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Note (optional)
              <input
                value={note}
                maxLength={500}
                onChange={(e) => setNote(e.target.value)}
                disabled={busy}
              />
            </label>
          </>
        )}
        {action === "keep" && (
          <>
            <label>
              Keep for (days)
              <input
                type="number"
                min={1}
                max={30}
                required
                value={days}
                onChange={(e) => setDays(e.target.value)}
                disabled={busy}
              />
            </label>
            <p className="field-hint">
              Auto Shuffle leaves these leads with their agents until then.
            </p>
          </>
        )}
        {action === "move" && (
          <label>
            Move to
            <select
              value={agent}
              onChange={(e) => setAgent(e.target.value)}
              disabled={busy}
            >
              <option value="">Choose an agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {(action === "keep" || action === "move") && (
          <label>
            Reason
            <input
              value={reason}
              minLength={5}
              maxLength={300}
              required
              onChange={(e) => setReason(e.target.value)}
              disabled={busy}
            />
          </label>
        )}
        </div>
        {error && <ErrorBox error={error} />}
        <div className="shuffle-confirm__buttons">
          <Button type="submit" disabled={busy || !ready}>
            Review {plural(picked.length, "lead")} before applying
          </Button>
        </div>
      </form>
    </>
  );
}
