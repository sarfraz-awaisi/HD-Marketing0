import "../../styles/leads.css";
import "../../styles/auto-shuffle.css";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarClock,
  Gauge,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Save,
  Shuffle,
  Timer,
  TriangleAlert,
  UserX,
  UsersRound,
} from "lucide-react";
import { api } from "../../lib/api";
import { formatLeadNo } from "../../lib/formatLeadNo";
import {
  Button,
  ErrorBox,
  Loader,
  Pagination,
  Table,
  useToast,
} from "../../components/common/UI";
import { LiveRuns, ReviewActions } from "../../components/leads/AutoShuffleLive";
import {
  Callout,
  ModeBadge,
  NumberField,
  ShuffleCard,
} from "../../components/leads/AutoShuffleUI";
import { reasonLabels, reviewLabels, ruleLabels } from "../../lib/autoShuffle";
// Update 096: Smart Auto Shuffle, Shadow Mode only. Administrators set the
// rules and run a dry run that lists which leads WOULD move, to whom and
// why, and which are left out. Nothing here moves a lead: there is no live
// mode, and existing Auto Assignment is separate and unchanged. Update 097:
// fairer rules, contact limits and a list of leads for administrators' review.
// Update 099: no percentages (receiving agents are ticked; the choice follows
// workload) and the protected pipeline's working days, state by state.
// Update 100: a receiving agent must also have worked recently (saved call
// outcomes on 3 of their last 5 working days with leads), with the reasons
// shown; administrators' exceptions are listed below the dry run.
// Update 101: Live mode (typing LIVE): each CRM work day from the run time,
// the dry run's plan is moved; Run now, the runs with every move, Undo within
// 48 hours, and decisions on the review list (Close as Lost, Keep, Move).
// Update 103: the run days chosen here alone decide when Auto Shuffle runs
// (not the CRM's work days), and receivers are no longer checked for recent
// work (update 100), their own day off or their shift end; approved leave,
// teams, earlier agents and the limits still apply.
// Update 108: nor does a lead go to an agent with 3 answered calls on it.
// Update 109: Not interested leads move too, until 3 agents have heard it.
const blockLabels = {
  team_only: "team members only",
  worked_3_times: "already worked it 3 times",
  heard_not_interested: "already heard Not interested",
  earlier_agents: "earlier agents",
  leave: "leave",
  day_off: "day off",
  capacity: "capacity",
  not_eligible: "not working recently or held",
};
export const protectedLabels = {
  active: "Protected, in time",
  approaching: "Approaching the limit",
  blocked: "Kept: commitment or open deal",
  kept: "Kept by an administrator",
  review: "For administrators' review",
  eligible: "Limit reached: would move",
  waiting: "Limit reached: waiting (limits)",
  excluded: "Agent no longer active",
};
const protectedDetail = (r) =>
  r.state === "kept"
    ? `next review ${r.detail}`
    : r.state === "blocked"
      ? r.detail === "commitment"
        ? "customer commitment ahead"
        : "open deal"
      : r.state === "review"
        ? reviewLabels[r.detail] || r.detail
        : r.state === "waiting"
          ? reasonLabels[r.detail] || r.detail
          : r.state === "eligible"
            ? `to ${r.to?.name}`
            : "";
const reviewText = (r) =>
  (r.protected ? "Protected pipeline: " : "") +
  (reviewLabels[r.reason] || r.reason) +
  (Array.isArray(r.detail) && r.detail.length
    ? ` (${r.detail.map((d) => blockLabels[d] || d).join(", ")})`
    : typeof r.detail === "number"
      ? ` (${r.detail} agents have called)`
      : "");
// The settings, grouped as the page shows them. Keys, minimums and maximums
// are exactly what the server accepts.
const field = (key, label, hint, unit, min, max) => ({ key, label, hint, unit, min, max });
const inactivityFields = [
  field("never_worked_days", "Never worked", "No saved call outcome yet.", "working days", 1, 30),
  field("interested_days", "Interested", "No meaningful contact since the Interested outcome.", "working days", 1, 30),
  field("missed_followup_days", "Missed follow-up", "Counted from the follow-up's due date.", "working days", 1, 30),
  field("low_priority_days", "Busy / Number off / No answer", "Since the latest of the outcomes ticked below. Not interested leads wait as long.", "working days", 1, 30),
  field(
    "protected_inactive_days",
    "Protected pipeline inactivity",
    "Without customer contact; then the lead is listed for review, or moved when nothing holds it.",
    "working days",
    15,
    60,
  ),
];
// Update 107: no protection limits (moves per lead, cooldown, contact gap,
// agents per customer) and no holding limits (open or uncalled leads): only
// the daily limits below decide how many shuffled leads an agent receives.
const capacityFields = [
  field("daily_cap", "Daily receiving limit", "Leads one agent receives per day, from all sources.", "per day", 1, 500),
  field("agent_daily_shuffle_cap", "Daily Shuffle limit per agent", "Shuffled leads one agent receives per day.", "per day", 1, 500),
  field("total_daily_shuffle_cap", "Total Shuffle moves per day", "Shuffled leads per day, all agents together.", "per day", 1, 5000),
];
const lowOutcomes = ["Busy", "Number off", "No answer"];
// Update 103: the days Auto Shuffle runs (ISO: 1 Monday … 7 Sunday).
const weekDays = [
  [1, "Monday"],
  [2, "Tuesday"],
  [3, "Wednesday"],
  [4, "Thursday"],
  [5, "Friday"],
  [6, "Saturday"],
  [7, "Sunday"],
];
const editable = [
  "mode",
  ...[...inactivityFields, ...capacityFields].map((f) => f.key),
  "low_priority_outcomes",
  "allow_previous_agents",
  "receivers",
  "excluded_agents",
  "run_at",
  "run_days",
];
const modeHelp = {
  off: "Nothing is checked and no lead moves.",
  shadow: "Dry run only: the page shows which leads would move and why. No lead moves.",
  live: "On each run day from the run time, the planned leads move within the daily limits. Every run can be undone for 48 hours.",
};
// What the form would save, to tell whether anything changed.
const snapshot = (f) =>
  JSON.stringify(
    editable.map((k) =>
      k === "receivers" || k === "excluded_agents"
        ? (f[k] || []).map((r) => r.agent_id).sort()
        : k === "low_priority_outcomes"
          ? [...(f.low_priority_outcomes || [])].sort()
          : k === "run_at"
            ? (f.run_at || "10:00").slice(0, 5)
            : k === "run_days"
              ? [...(f.run_days || [])].sort()
            : f[k],
    ),
  );

export default function AutoShuffle() {
  const settings = useQuery({
    queryKey: ["auto-shuffle-settings"],
    queryFn: ({ signal }) => api("/auto-shuffle/settings", { signal }),
  });
  return (
    <div className="auto-shuffle-page">
      <div className="page-heading shuffle-hero">
        <div className="shuffle-hero__text">
          <span className="eyebrow">LEAD PIPELINE SAFEGUARDS</span>
          <h1>Auto Shuffle</h1>
          <p className="shuffle-hero__subtitle">Smart Lead Recovery &amp; Distribution</p>
          <p className="shuffle-hero__lede">
            Moves leads that have gone without work to the receiving agents,
            within the daily limits. Do Not Contact leads are never moved, and
            Auto Assignment is not affected.
          </p>
        </div>
        {settings.data && <ModeBadge mode={settings.data.mode} />}
      </div>
      <details className="shuffle-explainer">
        <summary>How Auto Shuffle works</summary>
        <ul>
          <li>
            Shadow Mode: a dry run shows which leads would move to another
            agent, and why; no lead is moved.
          </li>
          <li>
            Live: on each run day from the run time, the leads the dry run
            plans are moved, within the daily limits, and every run can be
            undone for 48 hours.
          </li>
          <li>Do Not Contact leads are never moved.</li>
          <li>
            An agent who has already worked a lead 3 times never receives it
            again. Only calls the customer answered count; No answer, Busy,
            Number off and Wrong number do not.
          </li>
          <li>
            A Not interested lead goes to an agent who has not heard it from
            this customer yet, after all other leads. Once 3 different agents
            have heard it, the lead is never moved again and stays on the
            review list.
          </li>
          <li>
            A protected pipeline lead stays with its agent until it goes the
            protected working days without customer contact; then it is listed
            for review, or planned like any other lead when nothing holds it.
          </li>
          <li>Auto Assignment and its percentages are not affected.</li>
        </ul>
      </details>
      {settings.error ? (
        <ErrorBox error={settings.error} />
      ) : settings.isPending ? (
        <Loader variant="page" />
      ) : (
        <>
          <SettingsForm data={settings.data} />
          {settings.data.mode === "off" ? (
            <ShuffleCard label="Dry run" className="shuffle-off">
              <p className="shuffle-empty">
                Auto Shuffle is Off. Choose Shadow Mode and save to run a dry run.
              </p>
            </ShuffleCard>
          ) : (
            <Preview live={settings.data.mode === "live"} agents={settings.data.agents} />
          )}
          <LiveRuns live={settings.data.mode === "live"} />
        </>
      )}
    </div>
  );
}

function SettingsForm({ data }) {
  const client = useQueryClient();
  const toast = useToast();
  const [form, setForm] = useState(data);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [confirm, setConfirm] = useState("");
  useEffect(() => setForm(data), [data]);
  // Update 101: switching to Live needs the word LIVE.
  const goingLive = form.mode === "live" && data.mode !== "live";
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const receivers = form.receivers || [];
  const receives = (id) => receivers.some((r) => r.agent_id === id);
  const setReceives = (id, on) =>
    set(
      "receivers",
      on
        ? [...receivers.filter((r) => r.agent_id !== id), { agent_id: id }]
        : receivers.filter((r) => r.agent_id !== id),
    );
  // Update 102: agents excluded from Auto Shuffle (only once the CRM has it).
  // Excluding an agent also takes them off the receiving agents.
  const supportsAlone = Array.isArray(data.excluded_agents);
  // Update 103: run days (only once the CRM has them). The chosen days alone
  // decide, CRM days off included; one day at least stays chosen.
  const supportsRunDays = Array.isArray(data.run_days);
  const runDays = form.run_days || [];
  const chosenDays = weekDays.filter(([d]) => runDays.includes(d));
  const setRunDay = (d, on) =>
    set("run_days", on ? [...runDays.filter((x) => x !== d), d] : runDays.filter((x) => x !== d));
  const alone = form.excluded_agents || [];
  const leftAlone = (id) => alone.some((r) => r.agent_id === id);
  // Excluded accounts that are no longer active agents (disabled, deleted or
  // re-roled): shown in the same list, labelled, so the administrator sees
  // them. The CRM can exclude only active agents, so a save leaves them out,
  // and the page says so before saving.
  const activeIds = new Set((form.agents || []).map((a) => a.id));
  const known = new Map((data.excluded_inactive || []).map((x) => [x.agent_id, x]));
  const inactiveAlone = alone
    .filter((r) => !activeIds.has(r.agent_id))
    .map((r) => ({
      agent_id: r.agent_id,
      name: known.get(r.agent_id)?.name || `Account ${String(r.agent_id).slice(0, 8)}`,
      reason: known.get(r.agent_id)?.reason || "No longer an active agent",
    }));
  const setLeftAlone = (id, on) =>
    setForm((f) => {
      const list = (f.excluded_agents || []).filter((r) => r.agent_id !== id);
      return on
        ? {
            ...f,
            excluded_agents: [...list, { agent_id: id }],
            receivers: (f.receivers || []).filter((r) => r.agent_id !== id),
          }
        : { ...f, excluded_agents: list };
    });
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = Object.fromEntries(editable.map((k) => [k, form[k]]));
      body.receivers = receivers.map((r) => ({ agent_id: r.agent_id }));
      if (supportsAlone)
        body.excluded_agents = alone
          .filter((r) => activeIds.has(r.agent_id))
          .map((r) => ({ agent_id: r.agent_id }));
      else delete body.excluded_agents;
      body.run_at = (form.run_at || "10:00").slice(0, 5);
      if (supportsRunDays) body.run_days = [...runDays].sort((a, b) => a - b);
      else delete body.run_days;
      if (goingLive) body.confirm = confirm.trim();
      const saved = await api("/auto-shuffle/settings", {
        method: "PUT",
        body,
      });
      client.setQueryData(["auto-shuffle-settings"], saved);
      client.invalidateQueries({ queryKey: ["auto-shuffle-preview"] });
      client.invalidateQueries({ queryKey: ["auto-shuffle-runs"] });
      setConfirm("");
      toast("Auto Shuffle settings saved.");
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }
  // Unsaved changes: the form differs from what was last saved. Discard puts
  // the saved values back (nothing is sent).
  const dirty = snapshot(form) !== snapshot(data);
  function discard() {
    setForm(data);
    setConfirm("");
    setError(null);
  }
  const number = (f) => (
    <NumberField
      key={f.key}
      name={f.key}
      label={f.label}
      hint={f.hint}
      unit={f.unit}
      min={f.min}
      max={f.max}
      value={form[f.key]}
      onChange={(e) => set(f.key, Number(e.target.value))}
      disabled={busy}
    />
  );
  return (
    <form className="shuffle-settings" onSubmit={save} aria-label="Auto Shuffle settings">
      <ShuffleCard
        title="Mode and schedule"
        subtitle="Off, Shadow Mode (dry run) or Live, and when Live runs."
        icon={CalendarClock}
      >
        <div className="shuffle-fields">
          <div className="shuffle-field">
            <label htmlFor="shuffle-mode">Mode</label>
            <select
              id="shuffle-mode"
              className="shuffle-control"
              value={form.mode}
              onChange={(e) => set("mode", e.target.value)}
              disabled={busy}
              aria-describedby="shuffle-mode-hint"
            >
              <option value="off">Off</option>
              <option value="shadow">Shadow Mode (dry run, moves nothing)</option>
              <option value="live">Live (moves leads each working morning)</option>
            </select>
            <p id="shuffle-mode-hint" className="shuffle-field__hint">
              {modeHelp[form.mode]}
            </p>
          </div>
          <div className="shuffle-field">
            <label htmlFor="shuffle-run-at">Live run time</label>
            <input
              id="shuffle-run-at"
              className="shuffle-control"
              type="time"
              min="07:00"
              max="19:00"
              required
              value={(form.run_at || "10:00").slice(0, 5)}
              onChange={(e) => set("run_at", e.target.value)}
              disabled={busy}
              aria-describedby="shuffle-run-at-hint"
            />
            <p id="shuffle-run-at-hint" className="shuffle-field__hint">
              {supportsRunDays ? "On each run day below" : "Each CRM work day"}, Pakistan time.{" "}
              <span className="shuffle-field__range">07:00–19:00</span>
            </p>
          </div>
        </div>
        {supportsRunDays && (
          <fieldset className="shuffle-chips shuffle-run-days" aria-describedby="shuffle-run-days-status">
            <legend>Run days</legend>
            <p className="shuffle-field__hint">
              Auto Shuffle runs, and Run now works, only on the days ticked
              here, even when the CRM is closed that day. Agents receive
              shuffled leads on these days whatever their own shift or day
              off; only approved leave stops them. The dry run works every day.
            </p>
            {weekDays.map(([d, name]) => {
              const on = runDays.includes(d);
              return (
                <label key={d} className="shuffle-chip">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={(e) => setRunDay(d, e.target.checked)}
                    disabled={busy || (on && runDays.length === 1)}
                  />
                  <span>{name}</span>
                </label>
              );
            })}
            <p id="shuffle-run-days-status" className="shuffle-agents__status" role="status">
              {chosenDays.length === 7
                ? "Runs every day"
                : `Runs on ${chosenDays.map(([, n]) => n).join(", ")}`}
            </p>
          </fieldset>
        )}
        {goingLive && (
          <Callout tone="warning" icon={TriangleAlert} role="alert" className="shuffle-live-confirm">
            <p>
              Live moves real leads to other agents on each run day from the
              run time, within the daily limits below. Check the dry run and
              the limits first. Every run is listed and can be undone for 48
              hours.
            </p>
            <div className="shuffle-field">
              <label htmlFor="shuffle-live-confirm">Type LIVE to confirm</label>
              <input
                id="shuffle-live-confirm"
                className="shuffle-control"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                disabled={busy}
                autoComplete="off"
              />
            </div>
          </Callout>
        )}
      </ShuffleCard>

      <ShuffleCard
        title="Lead Inactivity Rules"
        subtitle="How long a lead may go without the right kind of work before Auto Shuffle considers it."
        icon={Timer}
      >
        <div className="shuffle-fields">
          {inactivityFields.slice(0, 3).map(number)}
          {number(inactivityFields[4])}
          <div className="shuffle-field-group">
            {number(inactivityFields[3])}
            <fieldset className="shuffle-chips">
              <legend>Low-priority outcomes</legend>
              {lowOutcomes.map((o) => (
                <label key={o} className="shuffle-chip">
                  <input
                    type="checkbox"
                    checked={form.low_priority_outcomes.includes(o)}
                    onChange={(e) =>
                      set(
                        "low_priority_outcomes",
                        e.target.checked
                          ? [...form.low_priority_outcomes, o]
                          : form.low_priority_outcomes.filter((x) => x !== o),
                      )
                    }
                    disabled={busy}
                  />
                  <span>{o}</span>
                </label>
              ))}
            </fieldset>
          </div>
        </div>
      </ShuffleCard>

      <ShuffleCard
        title="Previous Agents"
        subtitle="Whether a lead may go back to an agent who had it before."
        icon={RotateCcw}
      >
        <label className="shuffle-switch">
          <input
            type="checkbox"
            checked={form.allow_previous_agents}
            onChange={(e) => set("allow_previous_agents", e.target.checked)}
            disabled={busy}
            aria-describedby="shuffle-previous-hint"
          />
          <span className="shuffle-switch__text">
            <span className="shuffle-switch__label">
              Allow moving a lead back to an agent who had it before
            </span>
            <span id="shuffle-previous-hint" className="shuffle-field__hint">
              When off, a lead never goes back to an agent who already had it.
              When on, it can, until that agent has worked it 3 times
              (answered calls only).
            </span>
          </span>
        </label>
      </ShuffleCard>

      <ShuffleCard
        title="Receiving Capacity"
        subtitle="An agent who reaches a daily limit receives no more shuffled leads that day."
        icon={Gauge}
      >
        <div className="shuffle-fields">{capacityFields.map(number)}</div>
      </ShuffleCard>

      <ShuffleCard
        title="Receiving Agents"
        subtitle="Select the agents who receive shuffled leads."
        icon={UsersRound}
        aside={
          <span className="shuffle-count-pill">
            {receivers.length ? `${receivers.length} selected` : "All active agents"}
          </span>
        }
      >
        <fieldset className="shuffle-agents">
          <legend className="visually-hidden">
            Receiving agents. None ticked: every active agent can receive.
          </legend>
          <Callout tone={receivers.length ? "neutral" : "info"} icon={Shuffle}>
            <p>
              {receivers.length
                ? "Only the selected agents can receive, on the run days, whatever their own shift or day off. Approved leave and the limits above still apply."
                : "None selected: every active agent can receive, on the run days, whatever their own shift or day off. Approved leave and the limits above still apply."}
            </p>
            <p className="shuffle-callout__aside">
              No percentages: each lead goes to the receiving agent with the
              fewest leads not called yet, then the fewest received today,
              then the fewest open leads.
            </p>
          </Callout>
          <div className="shuffle-agent-grid">
            {form.agents.map((a) => (
              <label key={a.id} className={`shuffle-agent${leftAlone(a.id) ? " is-left-alone" : ""}`}>
                <input
                  type="checkbox"
                  checked={receives(a.id)}
                  onChange={(e) => setReceives(a.id, e.target.checked)}
                  disabled={busy || leftAlone(a.id)}
                />
                <span className="shuffle-agent__name">
                  {a.name}
                  {leftAlone(a.id) && <span className="shuffle-agent__note">Excluded</span>}
                </span>
              </label>
            ))}
          </div>
          <p className="shuffle-agents__status" role="status">
            {receivers.length
              ? `${receivers.length} receiving agent${receivers.length === 1 ? "" : "s"} chosen`
              : alone.length
                ? "Every active agent can receive, except excluded agents"
                : "Every active agent can receive"}
          </p>
        </fieldset>
      </ShuffleCard>

      {supportsAlone && (
        <ShuffleCard
          title="Exclude Agents"
          subtitle="Auto Shuffle rules never apply to these agents' leads, and they receive no shuffled leads."
          icon={UserX}
          aside={
            <span className="shuffle-count-pill">{alone.length ? `${alone.length} excluded` : "None"}</span>
          }
        >
          <fieldset className="shuffle-agents">
            <legend className="visually-hidden">
              Exclude agents. None ticked: Auto Shuffle checks every agent's leads.
            </legend>
            <Callout tone={alone.length ? "warning" : "neutral"} icon={UserX}>
              <p>
                No Auto Shuffle rule applies to an excluded agent's leads: they are
                not checked, moved or listed for review, and an excluded agent
                receives no shuffled lead. Undo can still give back a lead an earlier
                run moved away from them.
              </p>
              <p className="shuffle-callout__aside">
                Auto Assignment, and moves made by administrators or Team Leads, are not affected.
              </p>
            </Callout>
            <div className="shuffle-agent-grid">
              {form.agents.map((a) => (
                <label key={a.id} className="shuffle-agent">
                  <input
                    type="checkbox"
                    checked={leftAlone(a.id)}
                    onChange={(e) => setLeftAlone(a.id, e.target.checked)}
                    disabled={busy}
                  />
                  <span className="shuffle-agent__name">{a.name}</span>
                </label>
              ))}
              {inactiveAlone.map((r) => (
                <label key={r.agent_id} className="shuffle-agent">
                  <input
                    type="checkbox"
                    checked
                    onChange={(e) => setLeftAlone(r.agent_id, e.target.checked)}
                    disabled={busy}
                  />
                  <span className="shuffle-agent__name">
                    {r.name} <small>({r.reason})</small>
                  </span>
                </label>
              ))}
            </div>
            {inactiveAlone.length > 0 && (
              <p className="shuffle-agents__status">
                {inactiveAlone.map((r) => r.name).join(", ")}{" "}
                {inactiveAlone.length === 1 ? "is" : "are"} no longer an active agent and will be removed from this
                list when you save.
              </p>
            )}
            <p className="shuffle-agents__status" role="status">
              {alone.length
                ? `${alone.length} agent${alone.length === 1 ? "" : "s"} excluded`
                : "Auto Shuffle checks every agent's leads"}
            </p>
          </fieldset>
        </ShuffleCard>
      )}

      {error && <ErrorBox error={error} />}
      <div className="shuffle-actions">
        <p className={`shuffle-actions__state${dirty ? " is-dirty" : ""}`} aria-live="polite">
          {busy ? "Saving…" : dirty ? "Unsaved changes" : "All changes saved"}
        </p>
        <div className="shuffle-actions__buttons">
          <Button type="button" variant="secondary" onClick={discard} disabled={busy || !dirty}>
            <RotateCcw aria-hidden="true" />
            Discard changes
          </Button>
          <Button
            type="submit"
            className="shuffle-save"
            disabled={busy || (goingLive && confirm.trim() !== "LIVE")}
            aria-busy={busy || undefined}
          >
            {busy ? (
              <LoaderCircle className="shuffle-spin" aria-hidden="true" />
            ) : (
              <Save aria-hidden="true" />
            )}
            Save settings
          </Button>
        </div>
      </div>
    </form>
  );
}

const count = (map, labels) =>
  Object.entries(map || {}).map(([k, n]) => (
    <div className="pipeline-stat" key={k}>
      <span>{labels[k] || k}</span>
      <b>{n}</b>
    </div>
  ));

const pageSize = 50;
function Preview({ live, agents }) {
  const client = useQueryClient();
  const [pages, setPages] = useState({ move: 1, excluded: 1, review: 1, protected: 1 });
  // Update 101: the chosen review leads as the list showed them (any page),
  // with the agent seen, so a decision is checked against it.
  const [picked, setPicked] = useState({});
  const selected = Object.keys(picked);
  const params = new URLSearchParams({
    move_page: pages.move,
    excluded_page: pages.excluded,
    review_page: pages.review,
    protected_page: pages.protected,
    page_size: pageSize,
  });
  const query = useQuery({
    queryKey: ["auto-shuffle-preview", params.toString()],
    queryFn: ({ signal }) => api("/auto-shuffle/preview?" + params, { signal }),
    placeholderData: (previous) => previous,
  });
  if (query.error) return <ErrorBox error={query.error} />;
  if (query.isPending)
    return (
      <ShuffleCard label="Shadow Mode preview" title="Dry run" icon={Shuffle}>
        <Loader />
      </ShuffleCard>
    );
  const p = query.data;
  const withId = (list) => list.map((x) => ({ ...x, id: x.lead_id }));
  const lead = {
    key: "lead",
    label: "Lead",
    render: (r) => `${formatLeadNo(r.lead_no)} ${r.name}`,
  };
  const rule = {
    key: "rule",
    label: "Rule",
    render: (r) =>
      `${ruleLabels[r.rule] || r.rule} (${r.working_days} working days)` +
      (r.detail === "attempted" ? " · tried, no answer" : ""),
  };
  const from = { key: "from", label: "Current agent", render: (r) => r.from?.name };
  const subhead = (title, n) => (
    <div className="shuffle-subhead">
      <h3>{title}</h3>
      {n !== undefined && <span className="shuffle-count-pill">{n}</span>}
    </div>
  );
  return (
    <ShuffleCard
      label="Shadow Mode preview"
      className="shuffle-preview"
      title={live ? "Next run's plan (dry run) — not moved yet" : "Dry run — no lead has been moved"}
      subtitle="Which leads would move, to whom and why, and which are left out or need review."
      icon={Shuffle}
      aria-busy={query.isFetching || undefined}
      aside={
        <Button
          type="button"
          variant="secondary"
          onClick={() => query.refetch()}
          disabled={query.isFetching}
        >
          <RefreshCw className={query.isFetching ? "shuffle-spin" : undefined} aria-hidden="true" />
          Run dry run again
        </Button>
      }
    >
      <div className="pipeline-stats shuffle-stats is-totals" role="group" aria-label="Dry run totals">
        <div className="pipeline-stat">
          <span>Leads checked</span>
          <b>{p.totals.scanned}</b>
        </div>
        <div className="pipeline-stat">
          <span>Would move</span>
          <b>{p.totals.would_move}</b>
        </div>
        <div className="pipeline-stat">
          <span>Left out</span>
          <b>{p.totals.excluded}</b>
        </div>
        <div className="pipeline-stat">
          <span>Kept: customer commitment ahead</span>
          <b>{p.totals.commitments}</b>
        </div>
        <div className="pipeline-stat">
          <span>Kept: active deal</span>
          <b>{p.totals.active_deals ?? 0}</b>
        </div>
        <div className="pipeline-stat">
          <span>For administrators' review</span>
          <b>{p.totals.for_review ?? 0}</b>
        </div>
        {p.totals.left_alone > 0 && (
          <div className="pipeline-stat">
            <span>Not checked: excluded agents' leads</span>
            <b>{p.totals.left_alone}</b>
          </div>
        )}
      </div>
      {subhead("By rule")}
      <div className="pipeline-stats shuffle-stats" role="group" aria-label="By rule">
        {count(p.rule_counts, ruleLabels)}
      </div>
      {subhead("Why leads are left out")}
      <div className="pipeline-stats shuffle-stats" role="group" aria-label="Left out reasons">
        {count(p.exclusion_counts, reasonLabels)}
      </div>
      {Object.keys(p.totals.review || {}).length > 0 && (
        <p className="field-hint shuffle-note">
          Not shuffled, for review instead:{" "}
          {Object.entries(p.totals.review)
            .map(([o, n]) => `${reviewLabels[o] || o} ${n}`)
            .join(", ")}
          .
        </p>
      )}
      {subhead("Projected distribution")}
      <Table
        columns={[
          { key: "name", label: "Agent" },
          { key: "projected", label: "Would receive" },
          { key: "open_leads", label: "Open leads" },
          { key: "uncalled", label: "Not called yet" },
          { key: "today_received", label: "Received today" },
          { key: "shuffled_today", label: "Shuffled today" },
          {
            key: "on_leave",
            label: "On leave (today or next work day)",
            render: (r) => (r.on_leave ? "Leave" : "No"),
          },
        ]}
        rows={p.distribution.map((d) => ({ ...d, id: d.agent_id }))}
        empty="No active agents."
      />
      {subhead("Leads that would move", p.totals.would_move)}
      <Table
        columns={[
          lead,
          rule,
          from,
          { key: "to", label: "Would go to", render: (r) => r.to?.name },
          {
            key: "basis",
            label: "Why this agent",
            render: (r) =>
              r.basis
                ? `${r.basis.uncalled} not called · ${r.basis.received_today} today · ${r.basis.open_leads} open`
                : "",
          },
        ]}
        rows={withId(p.would_move)}
        empty="No lead would move."
      />
      <Pagination
        page={pages.move}
        count={p.totals.would_move}
        limit={pageSize}
        onPage={(move) => setPages((x) => ({ ...x, move }))}
      />
      {subhead("Leads left out", p.totals.excluded)}
      <Table
        columns={[
          lead,
          rule,
          from,
          { key: "reason", label: "Reason", render: (r) => reasonLabels[r.reason] || r.reason },
        ]}
        rows={withId(p.excluded)}
        empty="No lead was left out."
      />
      <Pagination
        page={pages.excluded}
        count={p.totals.excluded}
        limit={pageSize}
        onPage={(excluded) => setPages((x) => ({ ...x, excluded }))}
      />
      {subhead("For administrators' review (never moved automatically)", p.totals.for_review ?? 0)}
      <p className="field-hint">
        Tick leads to close them as Lost, keep them with their agent for a
        while, or move them to an agent you choose.
      </p>
      <Table
        columns={[
          lead,
          from,
          { key: "reason", label: "Reason", render: reviewText },
          { key: "working_days", label: "Working days since last activity" },
        ]}
        rows={withId(p.for_review || [])}
        empty="No lead needs review."
        selection={{
          ids: selected,
          max: 200,
          toggle: (id, on) =>
            setPicked((x) => {
              const { [id]: _gone, ...rest } = x;
              const row = (p.for_review || []).find((r) => r.lead_id === id);
              return on && row ? { ...rest, [id]: row } : rest;
            }),
          togglePage: (rows, on) =>
            setPicked((x) => {
              const next = { ...x };
              for (const r of rows) {
                if (on) next[r.id] = r;
                else delete next[r.id];
              }
              return next;
            }),
        }}
      />
      <ReviewActions
        picked={Object.values(picked)}
        agents={agents}
        reasonText={reviewText}
        onDone={() => {
          setPicked({});
          client.invalidateQueries({ queryKey: ["auto-shuffle-preview"] });
        }}
      />
      <Pagination
        page={pages.review}
        count={p.totals.for_review ?? 0}
        limit={pageSize}
        onPage={(review) => setPages((x) => ({ ...x, review }))}
      />
      {p.protected && (
        <>
          <div className="shuffle-subhead">
          <h3>
            Protected pipeline: {p.protected.after_days} working days without
            customer contact
          </h3>
          </div>
          <p className="field-hint">
            Counted from the latest answered call (by the agent or an
            administrator) or completed visit; notes and unanswered calls do not
            count. Approaching from {p.protected.approaching_from} working days.
          </p>
          <div className="pipeline-stats shuffle-stats" role="group" aria-label="Protected pipeline">
            {count(p.protected.states, protectedLabels)}
          </div>
          <Table
            columns={[
              lead,
              from,
              { key: "state", label: "State", render: (r) => protectedLabels[r.state] || r.state },
              { key: "working_days", label: "Working days without contact" },
              { key: "detail", label: "Detail", render: protectedDetail },
            ]}
            rows={withId(p.protected_leads || [])}
            empty="No protected lead is near its limit."
          />
          <Pagination
            page={pages.protected}
            count={p.protected.listed}
            limit={pageSize}
            onPage={(protectedPage) => setPages((x) => ({ ...x, protected: protectedPage }))}
          />
        </>
      )}
    </ShuffleCard>
  );
}
