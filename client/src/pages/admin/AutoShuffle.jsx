import "../../styles/leads.css";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
import { ReceivingSection, ReceivingStatus } from "../../components/leads/ReceivingEligibility";
import { LiveRuns, ReviewActions } from "../../components/leads/AutoShuffleLive";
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
const blockLabels = {
  team_only: "team members only",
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
const dayFields = [
  ["never_worked_days", "Never worked: working days with no saved outcome"],
  ["interested_days", "Interested: working days without meaningful contact"],
  ["missed_followup_days", "Missed follow-up: working days after the due date"],
  ["low_priority_days", "Busy / Number off / No answer: working days"],
];
const protectedField = [
  "protected_inactive_days",
  "Protected pipeline: working days without customer contact (then review or a move)",
  15,
  60,
];
const limitFields = [
  ["max_rotations", "Most automatic moves per lead", 0, 5],
  ["cooldown_hours", "Cooldown after a move (hours)", 0, 720],
  ["daily_cap", "Most leads one agent receives per day (all sources)", 1, 500],
  ["workload_cap", "Most open leads per receiving agent", 1, 100000],
  ["uncalled_cap", "Most uncalled leads per receiving agent", 1, 100000],
  ["agent_daily_shuffle_cap", "Most shuffled leads one agent receives per day", 1, 500],
  ["total_daily_shuffle_cap", "Most shuffled leads per day, all agents", 1, 5000],
  ["contact_gap_hours", "Leave out customers anyone spoke to within (hours)", 0, 720],
  ["max_agents_contacted", "Most agents who may call one customer", 1, 20],
];
const lowOutcomes = ["Busy", "Number off", "No answer"];
const editable = [
  "mode",
  ...dayFields.map(([k]) => k),
  ...limitFields.map(([k]) => k),
  protectedField[0],
  "low_priority_outcomes",
  "allow_previous_agents",
  "receivers",
  "run_at",
];

export default function AutoShuffle() {
  const settings = useQuery({
    queryKey: ["auto-shuffle-settings"],
    queryFn: ({ signal }) => api("/auto-shuffle/settings", { signal }),
  });
  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">LEAD PIPELINE SAFEGUARDS</span>
          <h1>Auto Shuffle</h1>
          <p>
            Shadow Mode: a dry run shows which leads would move to another
            agent, and why; no lead is moved. Live: each CRM work day from the
            run time, the leads the dry run plans are moved, within the daily
            limits, and every run can be undone for 48 hours. Do Not Contact
            leads are never moved. A protected pipeline lead stays with its
            agent until it goes the protected working days without customer
            contact; then it is listed for review, or planned like any other
            lead when nothing holds it. Auto Assignment and its percentages
            are not affected.
          </p>
        </div>
      </div>
      {settings.error ? (
        <ErrorBox error={settings.error} />
      ) : settings.isPending ? (
        <Loader variant="page" />
      ) : (
        <>
          <SettingsForm data={settings.data} />
          {settings.data.mode === "off" ? (
            <p className="empty">
              Auto Shuffle is Off. Choose Shadow Mode and save to run a dry run.
            </p>
          ) : (
            <Preview live={settings.data.mode === "live"} agents={settings.data.agents} />
          )}
          <LiveRuns live={settings.data.mode === "live"} />
          <ReceivingSection className="auto-shuffle-receiving" />
        </>
      )}
    </>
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
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = Object.fromEntries(editable.map((k) => [k, form[k]]));
      body.receivers = receivers.map((r) => ({ agent_id: r.agent_id }));
      body.run_at = (form.run_at || "10:00").slice(0, 5);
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
  const number = (key, label, min, max) => (
    <label key={key}>
      {label}
      <input
        type="number"
        min={min}
        max={max}
        required
        value={form[key] ?? ""}
        onChange={(e) => set(key, Number(e.target.value))}
        disabled={busy}
      />
    </label>
  );
  return (
    <form className="form-grid" onSubmit={save} aria-label="Auto Shuffle settings">
      <label>
        Mode
        <select
          value={form.mode}
          onChange={(e) => set("mode", e.target.value)}
          disabled={busy}
        >
          <option value="off">Off</option>
          <option value="shadow">Shadow Mode (dry run, moves nothing)</option>
          <option value="live">Live (moves leads each working morning)</option>
        </select>
      </label>
      {goingLive && (
        <div className="pipeline-hint" role="alert">
          <p>
            Live moves real leads to other agents each CRM work day from the
            run time, within the daily limits below. Check the dry run and
            the limits first. Every run is listed and can be undone for 48
            hours.
          </p>
          <label>
            Type LIVE to confirm
            <input value={confirm} onChange={(e) => setConfirm(e.target.value)} disabled={busy} autoComplete="off" />
          </label>
        </div>
      )}
      <label>
        Live: run time each CRM work day (Pakistan time)
        <input
          type="time"
          min="07:00"
          max="19:00"
          required
          value={(form.run_at || "10:00").slice(0, 5)}
          onChange={(e) => set("run_at", e.target.value)}
          disabled={busy}
        />
      </label>
      {dayFields.map(([k, label]) => number(k, label, 1, 30))}
      <fieldset>
        <legend>Low-priority outcomes</legend>
        {lowOutcomes.map((o) => (
          <label key={o}>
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
            />{" "}
            {o}
          </label>
        ))}
      </fieldset>
      {number(...protectedField)}
      {limitFields.map(([k, label, min, max]) => number(k, label, min, max))}
      <label>
        <input
          type="checkbox"
          checked={form.allow_previous_agents}
          onChange={(e) => set("allow_previous_agents", e.target.checked)}
          disabled={busy}
        />{" "}
        Allow moving a lead back to an agent who had it before
      </label>
      <fieldset>
        <legend>
          Receiving agents. None ticked: every active agent can receive.
        </legend>
        <p className="field-hint">
          No percentages: each lead goes to the eligible agent with the fewest
          leads not called yet, then the fewest received today, then the
          fewest open leads.
        </p>
        {form.agents.map((a) => (
          <label key={a.id}>
            <input
              type="checkbox"
              checked={receives(a.id)}
              onChange={(e) => setReceives(a.id, e.target.checked)}
              disabled={busy}
            />{" "}
            {a.name}
          </label>
        ))}
        <p className="field-hint" role="status">
          {receivers.length
            ? `${receivers.length} receiving agent${receivers.length === 1 ? "" : "s"} chosen`
            : "Every active agent can receive"}
        </p>
      </fieldset>
      {error && <ErrorBox error={error} />}
      <Button type="submit" disabled={busy || (goingLive && confirm.trim() !== "LIVE")}>
        Save settings
      </Button>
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
  if (query.isPending) return <Loader />;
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
  return (
    <section aria-label="Shadow Mode preview">
      <h2>{live ? "Next run's plan (dry run) — not moved yet" : "Dry run — no lead has been moved"}</h2>
      <Button type="button" onClick={() => query.refetch()} disabled={query.isFetching}>
        Run dry run again
      </Button>
      <div className="pipeline-stats" role="group" aria-label="Dry run totals">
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
      </div>
      <h3>By rule</h3>
      <div className="pipeline-stats" role="group" aria-label="By rule">
        {count(p.rule_counts, ruleLabels)}
      </div>
      <h3>Why leads are left out</h3>
      <div className="pipeline-stats" role="group" aria-label="Left out reasons">
        {count(p.exclusion_counts, reasonLabels)}
      </div>
      {Object.keys(p.totals.review || {}).length > 0 && (
        <p className="field-hint">
          Not shuffled, for review instead:{" "}
          {Object.entries(p.totals.review)
            .map(([o, n]) => `${reviewLabels[o] || o} ${n}`)
            .join(", ")}
          .
        </p>
      )}
      <h3>Projected distribution</h3>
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
            label: "Away (today or next work day)",
            render: (r) =>
              r.on_leave ? "Leave" : r.day_off ? "Day off" : r.shift_ending ? "Shift ends soon" : "No",
          },
          {
            key: "eligible",
            label: "Can receive",
            render: (r) =>
              r.eligible === undefined ? "—" : <ReceivingStatus ok={r.eligible} reasons={r.reasons || []} />,
          },
        ]}
        rows={p.distribution.map((d) => ({ ...d, id: d.agent_id }))}
        empty="No active agents."
      />
      <h3>Leads that would move</h3>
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
      <h3>Leads left out</h3>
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
      <h3>For administrators' review (never moved automatically)</h3>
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
          <h3>
            Protected pipeline: {p.protected.after_days} working days without
            customer contact
          </h3>
          <p className="field-hint">
            Counted from the latest answered call (by the agent or an
            administrator) or completed visit; notes and unanswered calls do not
            count. Approaching from {p.protected.approaching_from} working days.
          </p>
          <div className="pipeline-stats" role="group" aria-label="Protected pipeline">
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
    </section>
  );
}
