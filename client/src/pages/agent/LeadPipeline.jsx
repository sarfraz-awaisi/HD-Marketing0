import "../../styles/leads.css";
import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, date } from "../../lib/api";
import { useAuth } from "../../context/AuthContext";
import { invalidateWorkspace } from "../../lib/invalidateWorkspace";
import { useSteadyRows } from "../../lib/useSteadyRows";
import { useUrlFilters } from "../../lib/useUrlFilters";
import { followUpNotice } from "../../lib/calls";
import { formatLeadNo } from "../../lib/formatLeadNo";
import {
  Button,
  ErrorBox,
  Loader,
  Modal,
  Pagination,
  Table,
  useToast,
} from "../../components/common/UI";
import LeadPhone from "../../components/leads/LeadPhone";
import CallDialog from "../../components/calls/CallDialog";
import { ActiveFilters, LeadSearch } from "../../components/leads/LeadSearch";
import {
  ContactCell,
  PipelineFilters,
  pipelineFilterChips,
  temperatureChoices,
} from "../../components/leads/PipelineParts";
import {
  CustomerCell,
  DetailsLink,
  FollowUpCell,
  NoteCell,
  TemperatureBadge,
} from "../../components/leads/LeadCells";
import {
  ProtectionBadge,
  ProtectPrompt,
} from "../../components/leads/Protection";
import {
  categoryLabel,
  pipelineOutcomes,
  protectionCategories,
  protectionStateShort,
} from "../../lib/protection";
// Lead pipeline (updates 052 and 053): the agent's own leads with an
// answered call, latest contact first. Search, temperature and the latest
// call's outcome work together in the database, across every page. A
// lead whose calls never connected (Number off, say) is never here; it is
// found in Assigned leads. Update 055 adds My pipeline and Personally
// contacted, and marks a lead whose last answered call someone else logged.
// Update 093: every lead with a call outcome saved (any outcome, No answer
// too) or an answered call is in the pipeline, latest call first; and No
// longer yours lists, read-only, the leads the agent called that now belong
// to someone else, with only the agent's own calls and notes.
// Update 095: the Lead pipeline opens on the focused pipeline: leads whose
// latest conversation was Interested, Follow-up required, Deal discussion
// or Site visit scheduled, and the agent's protected leads, with their
// protection. All called keeps every called lead, as before.
const protectionChoices = [
  ["protected", "Protected"],
  ["unprotected", "Not protected yet"],
  ["attention", protectionStateShort.attention],
  ["review", protectionStateShort.review],
];
export default function LeadPipeline() {
  const { user } = useAuth(),
    location = useLocation(),
    qc = useQueryClient(),
    toast = useToast();
  const back = location.pathname + location.search;
  const [f, change] = useUrlFilters([
    "q",
    "temperature",
    "outcome",
    "country",
    "page",
    "view",
    "category",
    "protection",
  ]);
  const moved = f.view === "moved";
  const focused = !f.view;
  const [dialLead, setDialLead] = useState(null),
    [protectLead, setProtectLead] = useState(null);
  const page = Math.max(1, Number(f.page) || 1);
  const set = (values) => change({ ...values, page: null });
  const params = new URLSearchParams({
    view: "pipeline",
    page,
    ...(f.q ? { search: f.q } : {}),
    ...(f.temperature ? { temperature: f.temperature } : {}),
    ...(f.outcome && !focused ? { outcome: f.outcome } : {}),
    ...(f.country ? { country: f.country } : {}),
    ...(focused ? { focus: "pipeline" } : {}),
    ...(focused && f.category ? { category: f.category } : {}),
    ...(focused && f.protection ? { protection: f.protection } : {}),
  });
  const q = useQuery({
    queryKey: ["my-leads", user.id, params.toString()],
    queryFn: ({ signal }) => api("/my-leads?" + params, { signal }),
    // The current results stay while the next ones load; the table and
    // pages then show the page those results are for.
    placeholderData: (previous) => previous,
  });
  // On phones the list keeps its order while the agent calls, so saving a
  // call no longer sends them back to the top (lib/useSteadyRows).
  const steady = useSteadyRows(q.data?.data, params.toString());
  const call = (lead) => {
    steady.hold();
    setDialLead(lead);
  };
  // Update 093: the leads no longer yours; on the current view only for
  // their number.
  const movedParams = new URLSearchParams({
    page: moved ? page : 1,
    ...(moved && f.q ? { search: f.q } : {}),
  });
  const gone = useQuery({
    queryKey: ["my-leads-moved", user.id, movedParams.toString()],
    queryFn: ({ signal }) => api("/my-leads/moved?" + movedParams, { signal }),
    placeholderData: (previous) => previous,
  });
  const showView = (view) =>
    change({
      view: ["moved", "all"].includes(view) ? view : null,
      q: null,
      temperature: null,
      outcome: null,
      country: null,
      category: null,
      protection: null,
      page: null,
    });
  const filters = [
    ...pipelineFilterChips(focused ? { ...f, outcome: "" } : f, set),
    ...(focused && f.category
      ? [
          [
            `Outcome: ${categoryLabel(f.category)}`,
            () => set({ category: null }),
          ],
        ]
      : []),
    ...(focused && f.protection
      ? [
          [
            `Protection: ${protectionChoices.find(([v]) => v === f.protection)?.[1] || f.protection}`,
            () => set({ protection: null }),
          ],
        ]
      : []),
  ];
  const reset = () =>
    change({
      q: null,
      temperature: null,
      outcome: null,
      country: null,
      category: null,
      protection: null,
      page: null,
    });
  const categories = q.data?.categories;
  const counts = q.data?.temperatures;
  // Update 055: both counts cover every lead, whatever the filters.
  const totals = q.data?.pipeline_counts;
  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">YOUR CALLED LEADS</span>
          <h1>Lead pipeline</h1>
          <p>
            {focused
              ? "Your leads whose latest conversation was Interested, Follow-up required, Deal discussion or Site visit scheduled, and the leads you added to My Lead Pipeline. A protected lead stays with you and is not transferred automatically; you are still responsible for following up."
              : "Every lead of yours with a call outcome saved (No answer and Busy too) or an answered call, latest call first. Leads you called that now belong to someone else are under No longer yours."}
          </p>
        </div>
        <div className="actions">
          <Link className="button secondary" to="/leads">
            Assigned leads
          </Link>
        </div>
      </div>
      {totals && (
        <>
          <div
            className="pipeline-stats"
            role="group"
            aria-label="Pipeline counts"
          >
            <div className="pipeline-stat">
              <span>My pipeline</span>
              <b>{totals.pipeline}</b>
            </div>
            <div className="pipeline-stat">
              <span>Personally called</span>
              <b>{totals.personally_contacted}</b>
            </div>
            <div className="pipeline-stat">
              <span>No longer yours</span>
              <b>{gone.data?.total ?? "…"}</b>
            </div>
          </div>
          <p className="pipeline-count-note">
            My pipeline counts every lead of yours with a call outcome saved or
            an answered call. Personally called counts those with such a call
            you made yourself. On a lead reassigned to you, only calls made
            since it reached you count. No longer yours counts the leads you
            called that now belong to someone else.
          </p>
        </>
      )}
      <div className="review-tabs" role="tablist" aria-label="Pipeline view">
        {[
          ["", "Focused pipeline"],
          ["all", "All called"],
          ["moved", "No longer yours"],
        ].map(([value, label]) => (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={(f.view || "") === value}
            onClick={() => showView(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {moved ? (
        <MovedLeads
          query={gone}
          page={page}
          search={f.q}
          onSearch={(text) => set({ q: text })}
          onPage={(p) => change({ page: p > 1 ? p : null })}
        />
      ) : (
        <>
          {focused && categories && (
            <div
              className="pipeline-categories"
              role="group"
              aria-label="Focused pipeline by outcome"
            >
              <button
                type="button"
                className="category-count"
                aria-pressed={!f.category}
                onClick={() => set({ category: null })}
              >
                <span>All</span>
                <b>{categories.total}</b>
              </button>
              {protectionCategories.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className="category-count"
                  aria-pressed={f.category === value}
                  onClick={() =>
                    set({ category: f.category === value ? null : value })
                  }
                >
                  <span>{label}</span>
                  <b>{categories[value]}</b>
                </button>
              ))}
              <button
                type="button"
                className="category-count protected"
                aria-pressed={f.protection === "protected"}
                onClick={() =>
                  set({
                    protection:
                      f.protection === "protected" ? null : "protected",
                  })
                }
              >
                <span>Protected</span>
                <b>{categories.protected}</b>
              </button>
              {categories.needs_attention > 0 && (
                <span className="category-attention" role="note">
                  {categories.needs_attention} protected lead
                  {categories.needs_attention === 1 ? " needs" : "s need"}{" "}
                  attention
                </span>
              )}
            </div>
          )}
          {counts && (
            <div
              className="temperature-summary"
              role="group"
              aria-label="Pipeline leads by temperature"
            >
              {temperatureChoices.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={`temperature-count ${value}`}
                  aria-pressed={f.temperature === value}
                  onClick={() =>
                    set({ temperature: f.temperature === value ? null : value })
                  }
                >
                  <span>{label}</span>
                  <b>{counts[value]}</b>
                </button>
              ))}
            </div>
          )}
          <section className="panel">
            <div className="toolbar lead-toolbar">
              <PipelineFilters f={f} set={set} outcomes={!focused} />
              {focused && (
                <select
                  aria-label="Filter by protection"
                  value={f.protection}
                  onChange={(e) => set({ protection: e.target.value })}
                >
                  <option value="">Any protection</option>
                  {protectionChoices.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <ActiveFilters items={filters} onReset={reset} />
            <ErrorBox error={q.error} />
            {q.isPending ? (
              <Loader variant="table" />
            ) : q.error ? null : (
              <>
                <div className="pipeline-table">
                  <Table
                    showSerial
                    listOnPhone
                    page={q.data.page ?? page}
                    count={q.data.count}
                    rows={steady.rows}
                    empty={
                      filters.length
                        ? "No pipeline leads match these filters. Reset filters to see your whole pipeline."
                        : focused
                          ? "No leads in your focused pipeline yet. A lead appears here after a conversation marked Interested, Follow-up required, Deal discussion or Site visit scheduled. Every called lead is under All called."
                          : "No called leads yet. A lead appears here once you save a call outcome on it."
                    }
                    columns={[
                      {
                        key: "name",
                        label: "Customer",
                        render: (r) => <CustomerCell lead={r} back={back} />,
                      },
                      {
                        key: "phone",
                        label: "Phone",
                        render: (r) => <LeadPhone lead={r} onCall={call} />,
                      },
                      {
                        key: "temperature",
                        label: "Temperature",
                        render: (r) => (
                          <TemperatureBadge value={r.temperature} />
                        ),
                      },
                      {
                        key: "protection",
                        label: "Protection",
                        render: (r) =>
                          r.protection ? (
                            <ProtectionBadge protection={r.protection} />
                          ) : !r.contact_blocked &&
                            pipelineOutcomes.includes(
                              r.last_contact_outcome,
                            ) ? (
                            <Button
                              type="button"
                              variant="secondary"
                              className="protect-button"
                              aria-label={`Add ${r.name} to My Lead Pipeline`}
                              onClick={() => setProtectLead(r)}
                            >
                              Add to My Lead Pipeline
                            </Button>
                          ) : (
                            <span className="muted">—</span>
                          ),
                      },
                      {
                        key: "note",
                        label: "Agent notes",
                        render: (r) => <NoteCell lead={r} />,
                      },
                      {
                        key: "last_contact_at",
                        label: "Latest call",
                        render: (r) => <ContactCell lead={r} />,
                      },
                      {
                        key: "next_followup_at",
                        label: "Next follow-up",
                        render: (r) => <FollowUpCell lead={r} />,
                      },
                      {
                        key: "details",
                        label: "Details",
                        render: (r) => <DetailsLink lead={r} back={back} />,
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
          </section>
        </>
      )}
      {protectLead && (
        <Modal
          title="Add to My Lead Pipeline"
          onClose={() => setProtectLead(null)}
        >
          <ProtectPrompt
            lead={protectLead}
            outcome={protectLead.last_contact_outcome}
            onSkip={() => setProtectLead(null)}
            onDone={() => {
              setProtectLead(null);
              invalidateWorkspace(qc);
              toast("Added to My Lead Pipeline");
            }}
          />
        </Modal>
      )}
      {dialLead && (
        <CallDialog
          lead={dialLead}
          role={user.role}
          onClose={() => setDialLead(null)}
          onSaved={(result) => {
            steady.remember(dialLead, result);
            setDialLead(null);
            invalidateWorkspace(qc);
            toast(followUpNotice(result, date) || "Call saved");
          }}
        />
      )}
    </>
  );
}

// Update 093: leads the agent called that now belong to someone else (or to
// no one), read-only: their own calls, outcome, temperature and note. No
// phone number, no lead page, nothing of whoever has the lead now.
function MovedLeads({ query, page, search, onSearch, onPage }) {
  return (
    <section className="panel">
      <p className="pipeline-hint" role="note">
        Leads you called that now belong to someone else. You see only your own
        calls and notes; the lead&apos;s page, number and new work are for its
        current agent.
      </p>
      <div className="toolbar lead-toolbar">
        <LeadSearch
          value={search}
          onSearch={onSearch}
          label="Search leads no longer yours"
          placeholder="Search by name or HD number…"
        />
      </div>
      <ErrorBox error={query.error} />
      {query.isPending ? (
        <Loader variant="table" />
      ) : query.error ? null : (
        <>
          <Table
            showSerial
            listOnPhone
            page={query.data.page ?? page}
            count={query.data.count}
            rows={query.data.data}
            empty={
              search
                ? "No lead no longer yours matches your search."
                : "No leads you called belong to someone else."
            }
            columns={[
              {
                key: "name",
                label: "Customer",
                render: (r) => (
                  <span className="lead-moved">
                    <b>{r.name}</b>
                    <small>{formatLeadNo(r.lead_no)}</small>
                    <span className="badge">No longer yours</span>
                  </span>
                ),
              },
              {
                key: "last_call_at",
                label: "Your latest call",
                render: (r) => (
                  <span className="lead-contact">
                    <b>{date(r.last_call_at)}</b>
                    <small>
                      {r.last_call_outcome}
                      {r.calls > 1 ? ` · ${r.calls} calls` : ""}
                    </small>
                  </span>
                ),
              },
              {
                key: "temperature",
                label: "Your temperature",
                render: (r) => <TemperatureBadge value={r.temperature} />,
              },
              {
                key: "note",
                label: "Your notes",
                render: (r) => <NoteCell lead={r} />,
              },
            ]}
          />
          <Pagination
            page={query.data.page ?? page}
            count={query.data.count}
            onPage={onPage}
          />
        </>
      )}
    </section>
  );
}
