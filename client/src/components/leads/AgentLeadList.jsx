import "../../styles/leads.css";
import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, date } from "../../lib/api";
import { useAuth } from "../../context/AuthContext";
import MobileFilters from "../common/MobileFilters";
import { invalidateWorkspace } from "../../lib/invalidateWorkspace";
import { useSteadyRows } from "../../lib/useSteadyRows";
import { useUrlFilters } from "../../lib/useUrlFilters";
import { callOutcomes, followUpNotice } from "../../lib/calls";
import { firstCallState } from "../../lib/firstCall";
import {
  Button,
  ErrorBox,
  Loader,
  Modal,
  Pagination,
  Table,
  useToast,
} from "../common/UI";
import LeadForm from "./LeadForm";
import { formatLeadNo } from "../../lib/formatLeadNo";
import LeadPhone from "./LeadPhone";
import CallDialog from "../calls/CallDialog";
import { ActiveFilters, LeadSearch } from "./LeadSearch";
import LeadDates, { leadDaysQuery, leadDaysText } from "./LeadDates";
import {
  CustomerCell,
  DetailsLink,
  LastCallCell,
  TemperatureBadge,
} from "./LeadCells";
import { temperatures, temperatureText } from "../../lib/temperature";
// An agent's Assigned leads (updates 052 and 053): all of their leads (the
// page My leads opens on, update 094), or one file's leads, for the day's
// calling. # is the row's place in the list. The database searches every
// page by name or contact number and returns only the agent's own leads; a
// file keeps its import order. Update 094 adds the Hot, Warm and Cold
// filter, worked out in the database as in the Lead pipeline. Update 108
// adds the date filter: the leads assigned to them on one day or on several.
const callLabels = {
  uncalled: "New Leads",
  missed: "Missed first call",
};
export default function AgentLeadList({ importId }) {
  const { user } = useAuth(),
    location = useLocation(),
    qc = useQueryClient(),
    toast = useToast();
  const back = location.pathname + location.search;
  const [f, change] = useUrlFilters([
    "q",
    "call",
    "outcome",
    "temperature",
    "assignment",
    "from",
    "to",
    "page",
  ]);
  const [dialLead, setDialLead] = useState(null),
    [adding, setAdding] = useState(false);
  const page = Math.max(1, Number(f.page) || 1);
  const set = (values) => change({ ...values, page: null });
  const params = new URLSearchParams({
    view: "assigned",
    page,
    ...(importId ? { import_id: importId } : {}),
    ...(f.q ? { search: f.q } : {}),
    ...(f.call ? { call: f.call } : {}),
    ...(f.outcome ? { outcome: f.outcome } : {}),
    ...(f.temperature ? { temperature: f.temperature } : {}),
    ...(f.assignment ? { assignment: f.assignment } : {}),
    ...leadDaysQuery(f),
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
  const file = useQuery({
    queryKey: ["lead-import", user.id, user.role, importId],
    queryFn: ({ signal }) => api("/lead-imports/" + importId, { signal }),
    enabled: !!importId,
  });
  const filters = [
    // One file's leads: removing the file shows All my leads again, with
    // the other filters kept.
    ...(importId
      ? [
          [
            `File: ${file.data?.file_name || "Loading file…"}`,
            () => change({ import_id: null, page: null }),
          ],
        ]
      : []),
    ...(f.q ? [[`Search: ${f.q}`, () => set({ q: null })]] : []),
    ...(leadDaysText(f)
      ? [[`Received: ${leadDaysText(f)}`, () => set({ from: null, to: null })]]
      : []),
    ...(f.call ? [[callLabels[f.call], () => set({ call: null })]] : []),
    ...(f.outcome
      ? [[`Last call: ${f.outcome}`, () => set({ outcome: null })]]
      : []),
    ...(f.temperature
      ? [
          [
            `Temperature: ${temperatureText(f.temperature)}`,
            () => set({ temperature: null }),
          ],
        ]
      : []),
    ...(f.assignment
      ? [["Reassigned to me", () => set({ assignment: null })]]
      : []),
  ];
  const reset = () =>
    change({
      import_id: null,
      q: null,
      call: null,
      outcome: null,
      temperature: null,
      assignment: null,
      from: null,
      to: null,
      page: null,
    });
  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">ASSIGNED LEADS</span>
          <h1>All my leads</h1>
          <p>
            {importId
              ? `File: ${file.data?.file_name || "Loading file…"}`
              : "Every lead assigned to you, from every file and source."}
          </p>
        </div>
        <div className="actions">
          <Link className="button secondary" to="/leads?view=files">
            Lead files
          </Link>
          <Link className="button secondary" to="/leads/pipeline">
            Lead pipeline
          </Link>
          {/* Update 111: the agent adds a lead; it is theirs at once. */}
          {!importId && (
            <Button onClick={() => setAdding(true)}>+ Add lead</Button>
          )}
        </div>
      </div>
      <ErrorBox error={file.error} />
      <section className="panel">
        <div className="toolbar lead-toolbar">
          <LeadSearch value={f.q} onSearch={(q) => set({ q })} />
          <MobileFilters count={filters.length - (f.q ? 1 : 0)}>
            <LeadDates label="Date received" value={f} onChange={set} />
            <select
              aria-label="Filter by first call"
              value={f.call}
              onChange={(e) => set({ call: e.target.value })}
            >
              <option value="">Any first-call state</option>
              {Object.entries(callLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by last call"
              value={f.outcome}
              onChange={(e) => set({ outcome: e.target.value })}
            >
              <option value="">Any last call</option>
              {callOutcomes.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by temperature"
              value={f.temperature}
              onChange={(e) => set({ temperature: e.target.value })}
            >
              <option value="">All temperatures</option>
              {temperatures.map((t) => (
                <option key={t.value} value={t.value}>
                  {`${t.emoji} ${t.label}`}
                </option>
              ))}
            </select>
            {/* Update 061: leads that came from another agent. */}
            <select
              aria-label="Filter by assignment"
              value={f.assignment}
              onChange={(e) => set({ assignment: e.target.value })}
            >
              <option value="">Any assignment</option>
              <option value="reassigned">Reassigned to me</option>
            </select>
          </MobileFilters>
        </div>
        <ActiveFilters items={filters} onReset={reset} />
        <ErrorBox error={q.error} />
        {q.isPending ? (
          <Loader variant="table" />
        ) : q.error ? null : (
          <>
            <div className="assigned-table">
              <Table
                showSerial
                listOnPhone
                page={q.data.page ?? page}
                count={q.data.count}
                rows={steady.rows}
                empty={
                  filters.length
                    ? "No leads match your search or filters. Reset filters to see every lead."
                    : importId
                      ? "None of this file's leads are assigned to you."
                      : "No leads are assigned to you yet."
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
                    key: "first_call",
                    label: "First call",
                    render: (r) => {
                      const state = firstCallState(r);
                      return state ? (
                        <span className={`badge plain ${state.tone}`}>
                          {state.label}
                        </span>
                      ) : (
                        "—"
                      );
                    },
                  },
                  {
                    key: "last_call",
                    label: "Last contact",
                    render: (r) => <LastCallCell lead={r} />,
                  },
                  {
                    key: "temperature",
                    label: "Temperature",
                    render: (r) => <TemperatureBadge value={r.temperature} />,
                  },
                  {
                    key: "details",
                    label: "Actions",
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
      {adding && (
        <Modal title="Add a lead" onClose={() => setAdding(false)}>
          <p className="field-hint">
            The lead is yours at once, with the usual first-call deadline.
          </p>
          <LeadForm
            forAgent
            onSave={async (data) => {
              const lead = await api("/my-leads", {
                method: "POST",
                body: data,
              });
              invalidateWorkspace(qc);
              toast(`${formatLeadNo(lead?.lead_no)} added to your leads`);
              setAdding(false);
            }}
          />
        </Modal>
      )}
    </>
  );
}
