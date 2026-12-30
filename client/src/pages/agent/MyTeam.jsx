import "../../styles/dashboard.css";
import "../../styles/teams.css";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarCheck, Inbox, PhoneOff, UsersRound } from "lucide-react";
import { api } from "../../lib/api";
import { useAuth } from "../../context/AuthContext";
import { useLeadSelection } from "../../lib/useLeadSelection";
import { useDebouncedValue } from "../../lib/useDebouncedValue";
import { KpiTile } from "../../components/dashboard/Widgets";
import { LeadHistoryDialog } from "../../components/leads/LeadUsage";
import {
  Button,
  ErrorBox,
  Loader,
  Modal,
  Pagination,
  Table,
  useToast,
} from "../../components/common/UI";
import { activeOnly } from "../../lib/activeAccounts";
// My Team (update 098), for an agent who leads a team now. The server and
// the database decide that on every request and scope everything to the
// team's leads and current members; this page only shows what comes back.
// Read-only except giving the team's leads to its members. Full numbers one
// lead at a time (Show number), never kept after the dialog closes.
const tabs = [
  ["overview", "Overview"],
  ["leads", "Team leads"],
  ["performance", "Performance"],
  ["kpis", "Daily KPIs"],
  ["attendance", "Attendance"],
];
const pkDay = (offset = 0) =>
  new Date(Date.now() + 5 * 3600000 + offset * 86400000)
    .toISOString()
    .slice(0, 10);
const leadNo = (n) => `HD-${String(n).padStart(6, "0")}`;
const words = (v) => (v ? String(v).replaceAll("_", " ") : "—");

export default function MyTeam() {
  const [tab, setTab] = useState("overview");
  // Update 104: an agent who leads no team (by the sign-in's own record) is
  // told so here, without asking the server for a page it would refuse.
  const { user } = useAuth();
  const leads = Boolean(user?.team);
  const team = useQuery({
    queryKey: ["my-team"],
    queryFn: ({ signal }) => api("/my-team", { signal }),
    retry: false,
    enabled: leads,
  });
  if (!leads)
    return (
      <div className="page-heading">
        <div>
          <span className="eyebrow">MY TEAM</span>
          <h1>My Team</h1>
          <p>
            My Team is for the Team Lead of a team. You do not lead a team now;
            your own leads are in Assigned leads.
          </p>
        </div>
      </div>
    );
  if (team.isPending) return <Loader variant="page" />;
  if (team.error) return <ErrorBox error={team.error} />;
  const t = team.data;
  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">MY TEAM</span>
          <h1>{t.team.name}</h1>
          <p>
            You lead this team. You see its leads and current members only, and
            can give its leads to its members. Your own leads stay in Assigned
            leads.
          </p>
        </div>
      </div>
      <div className="review-tabs" role="tablist" aria-label="My Team">
        {tabs.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            className={tab === value ? "active" : ""}
            onClick={() => setTab(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "overview" && <Overview t={t} />}
      {tab === "leads" && <TeamLeads members={activeOnly(t.members)} />}
      {tab === "performance" && <Performance />}
      {tab === "kpis" && <Kpis />}
      {tab === "attendance" && <Attendance />}
    </>
  );
}

function Overview({ t }) {
  return (
    <>
      <div className="kpi-grid team-kpis">
        <KpiTile
          label="Members"
          value={activeOnly(t.members).length}
          icon={UsersRound}
        />
        <KpiTile
          label="Team leads"
          value={t.leads.allocated}
          note={`${t.leads.won} won`}
          icon={Inbox}
          tone="blue"
        />
        <KpiTile
          label="In the team's pool"
          value={t.leads.waiting}
          note="Waiting for an administrator"
          icon={CalendarCheck}
          tone="green"
        />
        <KpiTile
          label="Not called yet"
          value={t.leads.uncalled}
          note="Assigned, no outcome saved"
          icon={PhoneOff}
          tone="red"
        />
      </div>
      <section className="panel">
        <div className="panel-heading">
          <h2>Members</h2>
        </div>
        <Table
          columns={[
            {
              key: "name",
              label: "Member",
              render: (m) => (
                <>
                  {m.name}{" "}
                  {m.lead && (
                    <span className="badge team-lead-badge">Team Lead</span>
                  )}
                </>
              ),
            },
            { key: "leads", label: "Leads" },
            { key: "worked", label: "Worked" },
            { key: "uncalled", label: "Not called" },
            {
              key: "followups",
              label: "Follow-ups",
              render: (m) =>
                `${m.followups}${m.overdue ? ` (${m.overdue} overdue)` : ""}`,
            },
            { key: "visits", label: "Site visits" },
            { key: "deals", label: "Open deals" },
            { key: "won", label: "Won" },
            { key: "today", label: "Today", render: (m) => words(m.today) },
          ]}
          rows={activeOnly(t.members).map((m) => ({ ...m, id: m.agent_id }))}
          empty="No members."
        />
      </section>
    </>
  );
}

function TeamLeads({ members }) {
  const qc = useQueryClient(),
    toast = useToast();
  const [search, setSearch] = useState(""),
    [agent, setAgent] = useState(""),
    [call, setCall] = useState(""),
    [page, setPage] = useState(1),
    [assigning, setAssigning] = useState(false),
    [history, setHistory] = useState(null),
    [number, setNumber] = useState(null);
  const q = useDebouncedValue(search.trim(), 300);
  const params = new URLSearchParams({
    ...(q ? { search: q } : {}),
    ...(agent === "none"
      ? { assignment: "unassigned" }
      : agent
        ? { agent }
        : {}),
    ...(call ? { call } : {}),
  });
  const selection = useLeadSelection(params.toString(), 500);
  const list = useQuery({
    queryKey: ["my-team-leads", params.toString(), page],
    queryFn: ({ signal }) =>
      api(`/my-team/leads?${params}&page=${page}`, { signal }),
  });
  const names = Object.fromEntries(members.map((m) => [m.agent_id, m.name]));
  return (
    <section className="panel">
      <div className="toolbar">
        <input
          type="search"
          aria-label="Search team leads"
          placeholder="Search name, HD number or phone"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <select
          aria-label="Filter by member"
          value={agent}
          onChange={(e) => {
            setAgent(e.target.value);
            setPage(1);
          }}
        >
          <option value="">All members and the pool</option>
          <option value="none">In the team&apos;s pool</option>
          {members.map((m) => (
            <option key={m.agent_id} value={m.agent_id}>
              {m.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by first call"
          value={call}
          onChange={(e) => {
            setCall(e.target.value);
            setPage(1);
          }}
        >
          <option value="">Any first call</option>
          <option value="uncalled">Waiting for first call</option>
          <option value="missed">First call missed</option>
          <option value="never_called">Never called by anyone</option>
        </select>
      </div>
      {selection.ids.length > 0 && (
        <div
          className="bulk-action-bar"
          role="toolbar"
          aria-label="Selected lead actions"
        >
          <b>{selection.ids.length} selected</b>
          <Button onClick={() => setAssigning(true)}>Assign to a member</Button>
          <Button variant="secondary" onClick={selection.clear}>
            Clear selection
          </Button>
        </div>
      )}
      {list.isPending ? (
        <Loader variant="table" />
      ) : list.error ? (
        <ErrorBox error={list.error} />
      ) : (
        <>
          <Table
            selection={selection}
            columns={[
              {
                key: "name",
                label: "Lead",
                render: (l) => (
                  <>
                    <b>{l.name}</b>
                    <br />
                    <small>
                      {leadNo(l.lead_no)} · {l.masked_phone || "No number"}
                    </small>
                  </>
                ),
              },
              {
                key: "assigned_agent",
                label: "Member",
                render: (l) =>
                  l.assigned_agent
                    ? names[l.assigned_agent] || l.assigned_name
                    : "Team pool",
              },
              { key: "status", label: "Stage", render: (l) => words(l.status) },
              {
                key: "last_call_outcome",
                label: "Latest call",
                render: (l) =>
                  l.last_call_outcome ||
                  (l.last_call_at ? "No outcome" : "Not called"),
              },
              {
                key: "actions",
                label: "",
                render: (l) => (
                  <span className="team-row-actions">
                    <Button
                      variant="secondary"
                      onClick={() => setNumber({ lead: l })}
                    >
                      Show number
                    </Button>
                    <Button variant="secondary" onClick={() => setHistory(l)}>
                      History
                    </Button>
                  </span>
                ),
              },
            ]}
            rows={list.data.data}
            empty="No team leads match."
          />
          <Pagination page={page} count={list.data.count} onPage={setPage} />
        </>
      )}
      {assigning && (
        <AssignDialog
          ids={selection.ids}
          members={members.filter((m) => m.active)}
          onClose={() => setAssigning(false)}
          onDone={(r) => {
            setAssigning(false);
            selection.clear();
            qc.invalidateQueries({ queryKey: ["my-team-leads"] });
            qc.invalidateQueries({ queryKey: ["my-team"] });
            toast(
              `${r.assigned} assigned, ${r.skipped} already there, ${r.failed} not changed`,
            );
          }}
        />
      )}
      {history && (
        <LeadHistoryDialog
          lead={history}
          path={`/my-team/leads/${history.id}/history`}
          onClose={() => setHistory(null)}
        />
      )}
      {number && (
        <NumberDialog lead={number.lead} onClose={() => setNumber(null)} />
      )}
    </section>
  );
}

// One full number, asked for when opened and recorded like every number an
// agent opens (daily limit, Do Not Contact, audit). Not cached.
function NumberDialog({ lead, onClose }) {
  const q = useQuery({
    queryKey: ["team-lead-phone", lead.id],
    queryFn: ({ signal }) => api(`/leads/${lead.id}/phone`, { signal }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  return (
    <Modal title={`${lead.name} · ${leadNo(lead.lead_no)}`} onClose={onClose}>
      {q.isPending ? (
        <Loader />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <p className="team-number">
          <a href={`tel:${q.data.phone}`}>{q.data.phone}</a>
        </p>
      )}
      <p className="import-help">
        To log calls on this lead, give it to yourself from Team leads first.
      </p>
      <footer>
        <Button onClick={onClose}>Close</Button>
      </footer>
    </Modal>
  );
}

function AssignDialog({ ids, members, onClose, onDone }) {
  const [agent, setAgent] = useState(""),
    [busy, setBusy] = useState(false),
    [result, setResult] = useState(null),
    [error, setError] = useState("");
  async function confirm() {
    setBusy(true);
    setError("");
    try {
      const r = await api("/my-team/assign", {
        method: "POST",
        body: { lead_ids: ids, agent_id: agent },
      });
      if (r.failed) {
        setResult(r);
        setBusy(false);
      } else onDone(r);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }
  if (result)
    return (
      <Modal title="Assigned" onClose={() => onDone(result)}>
        <p>
          {result.assigned} assigned, {result.skipped} already there,{" "}
          {result.failed} not changed:
        </p>
        <ul className="team-kept-list">
          {result.results
            .filter((x) => x.result === "failed")
            .map((x) => (
              <li key={x.id}>
                {x.lead_no ? `${leadNo(x.lead_no)}: ` : ""}
                {x.reason}
              </li>
            ))}
        </ul>
        <footer>
          <Button onClick={() => onDone(result)}>Done</Button>
        </footer>
      </Modal>
    );
  return (
    <Modal title="Assign to a member" onClose={() => !busy && onClose()}>
      <ErrorBox error={error} />
      <p>
        Give {ids.length} selected {ids.length === 1 ? "lead" : "leads"} to one
        member of your team? The member starts fresh on each lead, with a new
        first-call deadline. Leads being worked on (a pending follow-up, a
        scheduled site visit, an open deal or a hot latest call), Won or Lost,
        protected, Do Not Contact and incoming social leads stay where they are
        for an administrator.
      </p>
      <label>
        Member
        <select value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">Choose a member</option>
          {members.map((m) => (
            <option key={m.agent_id} value={m.agent_id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <footer>
        <Button variant="secondary" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button disabled={busy || !agent} onClick={confirm}>
          {busy ? "Assigning…" : "Assign"}
        </Button>
      </footer>
    </Modal>
  );
}

function Range({ days, setDays }) {
  return (
    <div className="toolbar">
      <select
        aria-label="Period"
        value={days}
        onChange={(e) => setDays(Number(e.target.value))}
      >
        <option value={1}>Today</option>
        <option value={7}>Last 7 days</option>
        <option value={30}>Last 30 days</option>
      </select>
    </div>
  );
}

function Performance() {
  const [days, setDays] = useState(7);
  const from = new Date(`${pkDay(1 - days)}T00:00:00+05:00`).toISOString();
  const to = new Date(`${pkDay(1)}T00:00:00+05:00`).toISOString();
  const q = useQuery({
    queryKey: ["my-team-performance", from, to],
    queryFn: ({ signal }) =>
      api(
        `/my-team/performance?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        { signal },
      ),
  });
  const cols = [
    ["received", "Leads received"],
    ["calls", "Calls"],
    ["answered", "Answered"],
    ["interested", "Interested"],
    ["first_calls", "First calls"],
    ["on_time", "On time"],
    ["followups_created", "Follow-ups set"],
    ["talk_minutes", "Talk minutes"],
  ];
  return (
    <section className="panel">
      <Range days={days} setDays={setDays} />
      {q.isPending ? (
        <Loader variant="table" />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <Table
          columns={[
            { key: "name", label: "Member" },
            ...cols.map(([key, label]) => ({ key, label })),
          ]}
          rows={activeOnly(q.data.agents).map((a) => ({
            ...a,
            id: a.agent_id,
          }))}
          empty="No members."
        />
      )}
    </section>
  );
}

function Kpis() {
  const [day, setDay] = useState(pkDay());
  const q = useQuery({
    queryKey: ["my-team-kpis", day],
    queryFn: ({ signal }) => api(`/my-team/kpis?day=${day}`, { signal }),
  });
  return (
    <section className="panel">
      <div className="toolbar">
        <input
          type="date"
          aria-label="Day"
          value={day}
          max={pkDay()}
          onChange={(e) => e.target.value && setDay(e.target.value)}
        />
      </div>
      {q.isPending ? (
        <Loader variant="table" />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <Table
          columns={[
            { key: "name", label: "Member" },
            {
              key: "day_status",
              label: "Day",
              render: (m) => words(m.day_status),
            },
            {
              key: "answered",
              label: "Answered",
              render: (m) => `${m.answered} of ${m.expected}`,
            },
            {
              key: "kpis",
              label: "KPIs",
              render: (m) =>
                m.kpis.length ? (
                  <ul className="team-kpi-list">
                    {m.kpis.map((k) => (
                      <li key={k.id}>
                        {k.title}:{" "}
                        <b>
                          {k.answer == null
                            ? words(k.state) || "—"
                            : String(k.answer)}
                        </b>
                        {k.met === true ? " ✓" : k.met === false ? " ✗" : ""}
                      </li>
                    ))}
                  </ul>
                ) : (
                  "No KPIs"
                ),
            },
          ]}
          rows={activeOnly(q.data.members).map((m) => ({
            ...m,
            id: m.agent_id,
          }))}
          empty="No active members."
        />
      )}
    </section>
  );
}

function Attendance() {
  const [days, setDays] = useState(7);
  const from = pkDay(1 - days),
    to = pkDay();
  const q = useQuery({
    queryKey: ["my-team-attendance", from, to],
    queryFn: ({ signal }) =>
      api(`/my-team/attendance?from=${from}&to=${to}`, { signal }),
  });
  const count = (e, states) =>
    (e.days || []).filter((d) => states.includes(d.state)).length;
  return (
    <section className="panel">
      <Range days={days} setDays={setDays} />
      {q.isPending ? (
        <Loader variant="table" />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <Table
          columns={[
            { key: "name", label: "Member" },
            {
              key: "present",
              label: "Present",
              render: (e) => count(e, ["checked_in", "checked_out"]),
            },
            {
              key: "late",
              label: "Late",
              render: (e) =>
                (e.days || []).filter((d) => d.punctuality === "late").length,
            },
            {
              key: "absent",
              label: "Absent",
              render: (e) => count(e, ["absent"]),
            },
            {
              key: "leave",
              label: "Leave",
              render: (e) => count(e, ["leave"]),
            },
            {
              key: "today",
              label: "Latest day",
              render: (e) => words(e.days?.at(-1)?.state),
            },
          ]}
          rows={activeOnly(q.data.employees).map((e) => ({
            ...e,
            id: e.user_id,
          }))}
          empty="No members."
        />
      )}
      <p className="import-help">
        Read-only. Corrections and leave go to an administrator.
      </p>
    </section>
  );
}
