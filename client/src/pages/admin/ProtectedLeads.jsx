import "../../styles/leads.css";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, date } from "../../lib/api";
import { formatLeadNo } from "../../lib/formatLeadNo";
import { invalidateWorkspace } from "../../lib/invalidateWorkspace";
import { useUrlFilters } from "../../lib/useUrlFilters";
import {
  categoryLabel,
  protectionActions,
  protectionCategories,
  protectionEndReasons,
  protectionPatterns,
  protectionStateShort,
} from "../../lib/protection";
import {
  Button,
  ErrorBox,
  Loader,
  Modal,
  Pagination,
  Table,
  useToast,
} from "../../components/common/UI";
import { ActiveFilters, LeadSearch } from "../../components/leads/LeadSearch";
import {
  ProtectionBadge,
  ProtectionFlags,
  ReasonDialog,
} from "../../components/leads/Protection";
import { DncCustody } from "../../components/leads/DncCustody";
import { activeOnly } from "../../lib/activeAccounts";
// Update 095: administrators' view of protected leads. Agents protect their
// own leads after a qualifying conversation, with no limit on how many;
// here administrators see each agent's protected leads, the ones inactive
// or overdue, and patterns worth a look, and review a lead: keep it, extend
// its review date, or release it, always with a reason. Nothing here moves
// a lead to another agent. Do Not Contact records are listed and cleared
// here (administrators only, with a reason).
const tabs = [
  ["", "Overview"],
  ["list", "Protected leads"],
  ["dnc", "Do Not Contact"],
];
const stateChoices = [
  ["active", "Protected, active"],
  ["attention", protectionStateShort.attention],
  ["review", protectionStateShort.review],
  ["flagged", "Any warning"],
];
export default function ProtectedLeads() {
  const [f, change] = useUrlFilters([
    "tab",
    "agent",
    "state",
    "category",
    "q",
    "status",
    "page",
  ]);
  const overview = useQuery({
    queryKey: ["protection-overview"],
    queryFn: ({ signal }) => api("/protections/overview", { signal }),
  });
  const showTab = (tab) =>
    change({
      tab,
      agent: null,
      state: null,
      category: null,
      q: null,
      status: null,
      page: null,
    });
  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">LEAD PIPELINE SAFEGUARDS</span>
          <h1>Protected leads</h1>
          <p>
            Leads agents added to their Lead pipeline after an Interested,
            Follow-up required, Deal discussion or Site visit scheduled
            conversation. There is no limit on how many leads an agent protects;
            a protected lead is never transferred automatically. After 7 working
            days without activity it needs attention; after 14, or a follow-up
            more than 6 working days overdue, it is here for review and stays
            protected until you decide.
          </p>
        </div>
      </div>
      <div className="review-tabs" role="tablist" aria-label="Protected leads">
        {tabs.map(([value, label]) => (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={(f.tab || "") === value}
            onClick={() => showTab(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {f.tab === "list" ? (
        <ProtectionList f={f} change={change} overview={overview} />
      ) : f.tab === "dnc" ? (
        <ContactBlocks f={f} change={change} />
      ) : (
        <Overview
          query={overview}
          onAgent={(agent, state) =>
            change({
              tab: "list",
              agent,
              state: state || null,
              category: null,
              q: null,
              page: null,
            })
          }
        />
      )}
    </>
  );
}

function Overview({ query, onAgent }) {
  if (query.error) return <ErrorBox error={query.error} />;
  if (query.isPending) return <Loader variant="cards" />;
  const { totals } = query.data;
  const agents = activeOnly(query.data.agents);
  const count = (agent, key, state) =>
    agent[key] > 0 ? (
      <button
        type="button"
        className="link-button"
        aria-label={`${agent.name}: ${agent[key]} ${key.replace("_", " ")}`}
        onClick={() => onAgent(agent.agent_id, state)}
      >
        {agent[key]}
      </button>
    ) : (
      0
    );
  return (
    <>
      <div
        className="pipeline-stats"
        role="group"
        aria-label="Protected lead totals"
      >
        <div className="pipeline-stat">
          <span>Protected</span>
          <b>{totals.protected}</b>
        </div>
        <div className="pipeline-stat">
          <span>Attention required</span>
          <b>{totals.attention}</b>
        </div>
        <div className="pipeline-stat">
          <span>Needs review</span>
          <b>{totals.review}</b>
        </div>
        <div className="pipeline-stat">
          <span>Follow-ups overdue</span>
          <b>{totals.followups_overdue}</b>
        </div>
      </div>
      <section className="panel">
        <p className="pipeline-hint" role="note">
          Patterns are warnings to look at, never automatic actions. Working
          days follow the CRM&apos;s work days, holidays and each agent&apos;s
          approved leave.
        </p>
        <div className="protection-overview-table">
          <Table
            rows={agents.map((a) => ({ ...a, id: a.agent_id }))}
            empty="No agents yet."
            columns={[
              {
                key: "name",
                label: "Agent",
                render: (a) => (
                  <span>
                    <b>{a.name}</b>
                  </span>
                ),
              },
              {
                key: "total",
                label: "Protected",
                render: (a) => count(a, "total"),
              },
              {
                key: "categories",
                label: "Interested · Follow-up · Deal · Visit",
                render: (a) =>
                  `${a.interested} · ${a.follow_up} · ${a.deal_discussion} · ${a.site_visit}`,
              },
              {
                key: "recently_active",
                label: "Active (under 7 days)",
              },
              {
                key: "attention",
                label: "Attention",
                render: (a) => count(a, "attention", "attention"),
              },
              {
                key: "review",
                label: "Needs review",
                render: (a) => count(a, "review", "review"),
              },
              {
                key: "followups_overdue",
                label: "Follow-ups overdue",
              },
              {
                key: "patterns",
                label: "Patterns",
                render: (a) =>
                  a.patterns.length ? (
                    <ul className="protection-flags">
                      {a.patterns.map((p) => (
                        <li key={p}>{protectionPatterns[p] || p}</li>
                      ))}
                    </ul>
                  ) : (
                    <span className="muted">None</span>
                  ),
              },
            ]}
          />
        </div>
      </section>
    </>
  );
}

function ProtectionList({ f, change, overview }) {
  const [review, setReview] = useState(null),
    [history, setHistory] = useState(null);
  const page = Math.max(1, Number(f.page) || 1);
  const set = (values) => change({ ...values, page: null });
  const params = new URLSearchParams({
    page,
    ...(f.agent ? { agent: f.agent } : {}),
    ...(f.state ? { state: f.state } : {}),
    ...(f.category ? { category: f.category } : {}),
    ...(f.q ? { search: f.q } : {}),
  });
  const q = useQuery({
    queryKey: ["protections", params.toString()],
    queryFn: ({ signal }) => api("/protections?" + params, { signal }),
    placeholderData: (previous) => previous,
  });
  const agents = activeOnly(overview.data?.agents);
  const agentName = agents.find((a) => a.agent_id === f.agent)?.name;
  const chips = [
    ...(f.q ? [[`Search: ${f.q}`, () => set({ q: null })]] : []),
    ...(f.agent
      ? [[`Agent: ${agentName || "…"}`, () => set({ agent: null })]]
      : []),
    ...(f.state
      ? [
          [
            `State: ${stateChoices.find(([v]) => v === f.state)?.[1] || f.state}`,
            () => set({ state: null }),
          ],
        ]
      : []),
    ...(f.category
      ? [
          [
            `Category: ${categoryLabel(f.category)}`,
            () => set({ category: null }),
          ],
        ]
      : []),
  ];
  return (
    <section className="panel">
      <div className="toolbar lead-toolbar">
        <LeadSearch
          value={f.q}
          onSearch={(text) => set({ q: text })}
          label="Search protected leads"
          placeholder="Search by name or HD number…"
        />
        <select
          aria-label="Filter by agent"
          value={f.agent}
          onChange={(e) => set({ agent: e.target.value })}
        >
          <option value="">Any agent</option>
          {agents.map((a) => (
            <option key={a.agent_id} value={a.agent_id}>
              {a.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by state"
          value={f.state}
          onChange={(e) => set({ state: e.target.value })}
        >
          <option value="">Any state</option>
          {stateChoices.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by category"
          value={f.category}
          onChange={(e) => set({ category: e.target.value })}
        >
          <option value="">Any category</option>
          {protectionCategories.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <ActiveFilters
        items={chips}
        onReset={() =>
          change({
            q: null,
            agent: null,
            state: null,
            category: null,
            page: null,
          })
        }
      />
      <ErrorBox error={q.error} />
      {q.isPending ? (
        <Loader variant="table" />
      ) : q.error ? null : (
        <>
          <div className="protection-table">
            <Table
              showSerial
              page={q.data.page ?? page}
              count={q.data.count}
              rows={q.data.data}
              empty={
                chips.length
                  ? "No protected leads match these filters."
                  : "No protected leads yet."
              }
              columns={[
                {
                  key: "name",
                  label: "Lead",
                  render: (r) => (
                    <Link to={"/leads/" + r.lead_id}>
                      {formatLeadNo(r.lead_no)} · {r.name}
                    </Link>
                  ),
                },
                { key: "agent_name", label: "Agent" },
                {
                  key: "category",
                  label: "Category",
                  render: (r) => categoryLabel(r.protection.category),
                },
                {
                  key: "state",
                  label: "State",
                  render: (r) => (
                    <>
                      <ProtectionBadge protection={r.protection} />
                      <ProtectionFlags protection={r.protection} />
                    </>
                  ),
                },
                {
                  key: "activity",
                  label: "Last activity",
                  render: (r) => (
                    <span className="lead-contact">
                      <b>{date(r.protection.last_activity_at)}</b>
                      <small>
                        {r.protection.inactive_days} working day
                        {r.protection.inactive_days === 1 ? "" : "s"} ago
                      </small>
                      {r.latest_answered && (
                        <small>
                          Latest conversation: {r.latest_answered.outcome}
                        </small>
                      )}
                    </span>
                  ),
                },
                {
                  key: "followup",
                  label: "Follow-up",
                  render: (r) =>
                    r.protection.followup_due_at ? (
                      <span className="lead-contact">
                        <b>{date(r.protection.followup_due_at)}</b>
                        {r.protection.followup_overdue_days > 0 && (
                          <small className="lead-later-call">
                            Overdue {r.protection.followup_overdue_days} working
                            day
                            {r.protection.followup_overdue_days === 1
                              ? ""
                              : "s"}
                          </small>
                        )}
                        {r.protection.postponements > 0 && (
                          <small>Postponed {r.protection.postponements}×</small>
                        )}
                      </span>
                    ) : (
                      <span className="muted">None pending</span>
                    ),
                },
                {
                  key: "review_after",
                  label: "Next review",
                  render: (r) =>
                    r.protection.review_after
                      ? date(r.protection.review_after)
                      : "—",
                },
                {
                  key: "actions",
                  label: "Actions",
                  render: (r) => (
                    <span className="actions">
                      <Button
                        type="button"
                        variant="secondary"
                        aria-label={`Review ${r.name}`}
                        onClick={() => setReview(r)}
                      >
                        Review
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        aria-label={`History of ${r.name}`}
                        onClick={() => setHistory(r)}
                      >
                        History
                      </Button>
                    </span>
                  ),
                },
              ]}
            />
          </div>
          <Pagination
            page={q.data.page ?? page}
            count={q.data.count}
            onPage={(p) => change({ page: p > 1 ? p : null })}
          />
        </>
      )}
      {review && <ReviewDialog row={review} onClose={() => setReview(null)} />}
      {history && (
        <HistoryDialog row={history} onClose={() => setHistory(null)} />
      )}
    </section>
  );
}

// Asia/Karachi calendar date, n days from today, as YYYY-MM-DD.
const karachiDate = (days) =>
  new Date(Date.now() + days * 86400000).toLocaleDateString("en-CA", {
    timeZone: "Asia/Karachi",
  });
function ReviewDialog({ row, onClose }) {
  const qc = useQueryClient(),
    toast = useToast();
  const [action, setAction] = useState("keep"),
    [after, setAfter] = useState(karachiDate(14));
  return (
    <ReasonDialog
      title={`Review ${formatLeadNo(row.lead_no)} · ${row.name}`}
      intro={`${row.agent_name} protected this lead (${categoryLabel(row.protection.category)}). Reviewed ${row.protection.review_count} time${row.protection.review_count === 1 ? "" : "s"}, extended ${row.protection.extension_count} time${row.protection.extension_count === 1 ? "" : "s"}.`}
      label="Reason"
      min={10}
      max={1000}
      submit={
        action === "release"
          ? "Release protection"
          : action === "extend"
            ? "Extend review date"
            : "Keep protected"
      }
      danger={action === "release"}
      ready={action !== "extend" || !!after}
      onClose={onClose}
      onSubmit={async (reason) => {
        await api(`/protections/${row.id}/review`, {
          method: "POST",
          body: {
            action,
            reason,
            ...(action === "extend" ? { review_after: after } : {}),
          },
        });
        invalidateWorkspace(qc);
        toast(
          action === "release"
            ? "Protection released. The lead stays with its agent."
            : action === "extend"
              ? "Review date extended"
              : "Kept protected",
        );
        onClose();
      }}
    >
      <ProtectionFlags protection={row.protection} />
      <fieldset className="review-actions">
        <legend>Decision</legend>
        {[
          ["keep", "Keep protected (next review in 14 days)"],
          ["extend", "Extend the review date"],
          [
            "release",
            "Release protection (the lead stays with the agent, unprotected)",
          ],
        ].map(([value, label]) => (
          <label key={value}>
            <input
              type="radio"
              name="review-action"
              value={value}
              checked={action === value}
              onChange={() => setAction(value)}
            />
            {label}
          </label>
        ))}
      </fieldset>
      {action === "extend" && (
        <label>
          Next review date
          <input
            type="date"
            aria-label="Next review date"
            min={karachiDate(1)}
            max={karachiDate(180)}
            value={after}
            onChange={(e) => setAfter(e.target.value)}
          />
        </label>
      )}
    </ReasonDialog>
  );
}

function HistoryDialog({ row, onClose }) {
  const q = useQuery({
    queryKey: ["protections", "history", row.id],
    queryFn: ({ signal }) => api(`/protections/${row.id}/history`, { signal }),
  });
  return (
    <Modal
      title={`History · ${formatLeadNo(row.lead_no)} · ${row.name}`}
      onClose={onClose}
    >
      <ErrorBox error={q.error} />
      {q.isPending ? (
        <Loader rows={3} />
      ) : q.error ? null : (
        <ol className="protection-history">
          {q.data.events.map((e, i) => (
            <li key={i}>
              <b>{protectionActions[e.action] || e.action}</b>{" "}
              <small>
                {date(e.at)} · {e.actor_name}
              </small>
              {e.details?.end_reason && (
                <small>
                  Because{" "}
                  {protectionEndReasons[e.details.end_reason] ||
                    e.details.end_reason}
                </small>
              )}
              {e.details?.category && (
                <small>Category: {categoryLabel(e.details.category)}</small>
              )}
              {e.review_after && (
                <small>Next review: {date(e.review_after)}</small>
              )}
              {e.reason && <small>“{e.reason}”</small>}
            </li>
          ))}
        </ol>
      )}
    </Modal>
  );
}

function ContactBlocks({ f, change }) {
  const qc = useQueryClient(),
    toast = useToast();
  const [clearing, setClearing] = useState(null);
  const page = Math.max(1, Number(f.page) || 1);
  const status = f.status || "open";
  const params = new URLSearchParams({
    page,
    status,
    ...(f.q ? { search: f.q } : {}),
  });
  const q = useQuery({
    queryKey: ["contact-blocks", params.toString()],
    queryFn: ({ signal }) => api("/contact-blocks?" + params, { signal }),
    placeholderData: (previous) => previous,
  });
  return (
    <section className="panel">
      <p className="pipeline-hint" role="note">
        Customers who asked not to be contacted. Their number is hidden from
        everyone, calls cannot be logged, and the lead is not given to an agent
        (Auto Assign, files, distribution and manual assignment all skip it).
        Matching uses the exact full number only. Clearing needs a reason and is
        kept in the audit history; records are never deleted.
      </p>
      <DncCustody />
      <div className="toolbar lead-toolbar">
        <LeadSearch
          value={f.q}
          onSearch={(text) => change({ q: text, page: null })}
          label="Search Do Not Contact"
          placeholder="Search by name or HD number…"
        />
        <select
          aria-label="Filter by status"
          value={status}
          onChange={(e) =>
            change({
              status: e.target.value === "open" ? null : e.target.value,
              page: null,
            })
          }
        >
          <option value="open">In force</option>
          <option value="cleared">Cleared</option>
          <option value="all">All</option>
        </select>
      </div>
      <ErrorBox error={q.error} />
      {q.isPending ? (
        <Loader variant="table" />
      ) : q.error ? null : (
        <>
          <Table
            showSerial
            page={q.data.page ?? page}
            count={q.data.count}
            rows={q.data.data}
            empty="No Do Not Contact records here."
            columns={[
              {
                key: "lead",
                label: "Lead",
                render: (r) =>
                  r.lead_id && !r.lead_deleted ? (
                    <Link to={"/leads/" + r.lead_id}>
                      {formatLeadNo(r.lead_no)} · {r.lead_name}
                    </Link>
                  ) : (
                    <span className="muted">
                      {r.lead_no
                        ? `${formatLeadNo(r.lead_no)} · ${r.lead_name} (deleted)`
                        : "Lead erased; the number stays blocked"}
                    </span>
                  ),
              },
              { key: "reason", label: "What the customer asked" },
              {
                key: "created_at",
                label: "Recorded",
                render: (r) => (
                  <span className="lead-contact">
                    <b>{date(r.created_at)}</b>
                    <small>{r.created_by_name || "A former user"}</small>
                  </span>
                ),
              },
              {
                key: "agent_name",
                label: "Agent now",
                render: (r) => r.agent_name || "Unassigned",
              },
              {
                key: "other_leads",
                label: "Other leads, same number",
                render: (r) => r.other_leads,
              },
              {
                key: "status",
                label: "Status",
                render: (r) =>
                  r.cleared_at ? (
                    <span className="lead-contact">
                      <b>Cleared {date(r.cleared_at)}</b>
                      <small>
                        {r.cleared_by_name || "A former user"}: “
                        {r.clear_reason}”
                      </small>
                    </span>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      aria-label={`Clear Do Not Contact for ${r.lead_name || "this number"}`}
                      onClick={() => setClearing(r)}
                    >
                      Clear
                    </Button>
                  ),
              },
            ]}
          />
          <Pagination
            page={q.data.page ?? page}
            count={q.data.count}
            onPage={(p) => change({ page: p > 1 ? p : null })}
          />
        </>
      )}
      {clearing && (
        <ReasonDialog
          title="Clear Do Not Contact"
          intro="Only when the customer asked to be contacted again, or it was recorded by mistake. The number is shown and can be called again; the lead is not reassigned."
          label="Reason for clearing"
          min={10}
          max={500}
          submit="Clear Do Not Contact"
          danger
          onClose={() => setClearing(null)}
          onSubmit={async (reason) => {
            await api(`/contact-blocks/${clearing.id}/clear`, {
              method: "POST",
              body: { reason },
            });
            invalidateWorkspace(qc);
            toast("Do Not Contact cleared");
            setClearing(null);
          }}
        />
      )}
    </section>
  );
}
