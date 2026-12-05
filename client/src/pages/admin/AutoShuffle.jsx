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
// Update 096: Smart Auto Shuffle, Shadow Mode only. Administrators set the
// rules and run a dry run that lists which leads WOULD move, to whom and
// why, and which are left out. Nothing here moves a lead: there is no live
// mode, and existing Auto Assignment is separate and unchanged. Update 097:
// fairer rules, contact limits and a list of leads for administrators' review.
export const ruleLabels = {
  never_worked: "Never worked",
  interested: "Interested, no contact",
  missed_followup: "Missed follow-up",
  low_priority: "Busy / Number off / No answer",
};
export const reasonLabels = {
  do_not_contact: "Do Not Contact",
  protected: "Protected lead",
  cooldown: "Moved recently (cooldown)",
  max_rotations: "Rotation limit reached",
  no_eligible_receiver: "No eligible receiving agent",
  agent_inactive: "Current agent no longer active",
  recent_contact: "Customer spoken to recently",
  daily_limit: "Daily limit reached (waits for a later day)",
};
export const reviewLabels = {
  followup_missing: "Follow-up required, no follow-up booked ahead",
  visit_missing: "Site visit scheduled, no visit booked or completed",
  deal_missing: "Deal discussion, no open deal",
  deal_stale: "Open deal, no recent contact",
  high_exposure: "High contact exposure",
  no_safe_receiver: "No safe receiving agent",
};
const blockLabels = { earlier_agents: "earlier agents", leave: "leave", capacity: "capacity" };
const reviewText = (r) =>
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
  "low_priority_outcomes",
  "allow_previous_agents",
  "receivers",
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
            Shadow Mode only: a dry run shows which leads would move to another
            agent, and why. No lead is moved. Protected and Do Not Contact
            leads are never moved, and Auto Assignment is not affected.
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
          {settings.data.mode === "shadow" ? (
            <Preview />
          ) : (
            <p className="empty">
              Auto Shuffle is Off. Choose Shadow Mode and save to run a dry run.
            </p>
          )}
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
  useEffect(() => setForm(data), [data]);
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const receivers = form.receivers || [];
  const percentOf = (id) =>
    receivers.find((r) => r.agent_id === id)?.percent ?? "";
  const setPercent = (id, value) =>
    set(
      "receivers",
      value === ""
        ? receivers.filter((r) => r.agent_id !== id)
        : [
            ...receivers.filter((r) => r.agent_id !== id),
            { agent_id: id, percent: Number(value) },
          ],
    );
  const total = receivers.reduce((n, r) => n + r.percent, 0);
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = Object.fromEntries(editable.map((k) => [k, form[k]]));
      const saved = await api("/auto-shuffle/settings", {
        method: "PUT",
        body,
      });
      client.setQueryData(["auto-shuffle-settings"], saved);
      client.invalidateQueries({ queryKey: ["auto-shuffle-preview"] });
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
        </select>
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
          Receiving agents (percent). Leave all empty to share equally.
        </legend>
        {form.agents.map((a) => (
          <label key={a.id}>
            {a.name}
            <input
              type="number"
              min={1}
              max={100}
              aria-label={`${a.name} percent`}
              value={percentOf(a.id)}
              onChange={(e) => setPercent(a.id, e.target.value)}
              disabled={busy}
            />
          </label>
        ))}
        {receivers.length > 0 && (
          <p className="field-hint" role="status">
            Total {total}%{total !== 100 && " — must add up to 100"}
          </p>
        )}
      </fieldset>
      {error && <ErrorBox error={error} />}
      <Button type="submit" disabled={busy}>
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
function Preview() {
  const [pages, setPages] = useState({ move: 1, excluded: 1, review: 1 });
  const params = new URLSearchParams({
    move_page: pages.move,
    excluded_page: pages.excluded,
    review_page: pages.review,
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
      <h2>Dry run — no lead has been moved</h2>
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
          { key: "percent", label: "Share", render: (r) => `${r.percent}` },
          { key: "projected", label: "Would receive" },
          { key: "open_leads", label: "Open leads" },
          { key: "uncalled", label: "Not called yet" },
          { key: "today_received", label: "Received today" },
          { key: "shuffled_today", label: "Shuffled today" },
          { key: "on_leave", label: "On leave (today or next work day)", render: (r) => (r.on_leave ? "Yes" : "No") },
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
      <Table
        columns={[
          lead,
          from,
          { key: "reason", label: "Reason", render: reviewText },
          { key: "working_days", label: "Working days since last activity" },
        ]}
        rows={withId(p.for_review || [])}
        empty="No lead needs review."
      />
      <Pagination
        page={pages.review}
        count={p.totals.for_review ?? 0}
        limit={pageSize}
        onPage={(review) => setPages((x) => ({ ...x, review }))}
      />
    </section>
  );
}
