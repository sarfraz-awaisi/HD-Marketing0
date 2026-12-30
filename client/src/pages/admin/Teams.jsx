import "../../styles/dashboard.css";
import "../../styles/teams.css";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Inbox, Network, TriangleAlert, UsersRound } from "lucide-react";
import { api } from "../../lib/api";
import { KpiTile } from "../../components/dashboard/Widgets";
import {
  Button,
  ErrorBox,
  Loader,
  Modal,
  Table,
  useToast,
} from "../../components/common/UI";
import { activeOnly } from "../../lib/activeAccounts";
// Team management (update 098), administrators only. Teams, their Team Lead
// and members, each team's leads and membership history. Leads go into a
// team from All leads (Move to team); this page opens a team's leads there.
// Every change is confirmed here and checked again, under the assignment
// lock, in the database, which records it in Audit history.
const day = (v) =>
  v
    ? new Date(v).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
      })
    : "—";
const monthAgo = () => new Date(Date.now() - 30 * 86400000).toISOString();
const sumOf = (rows, key) => rows.reduce((n, r) => n + (r[key] || 0), 0);

export default function Teams() {
  const qc = useQueryClient(),
    toast = useToast();
  const [dialog, setDialog] = useState(null);
  const q = useQuery({
    queryKey: ["teams"],
    queryFn: ({ signal }) => api("/teams", { signal }),
  });
  // Each team's last 30 days, from Team performance (members' rows added).
  const [since] = useState(monthAgo);
  const perf = useQuery({
    queryKey: ["teams-performance", since],
    queryFn: ({ signal }) =>
      api(
        `/reports/team?from=${encodeURIComponent(since)}&to=${encodeURIComponent(new Date().toISOString())}`,
        { signal },
      ),
    retry: false,
  });
  const done = (message) => {
    setDialog(null);
    qc.invalidateQueries({ queryKey: ["teams"] });
    if (message) toast(message);
  };
  if (q.isPending) return <Loader variant="page" />;
  if (q.error) return <ErrorBox error={q.error} />;
  const { teams, agents, company_pool } = q.data;
  const free = agents.filter((a) => a.active && !a.team_id);
  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">TEAM</span>
          <h1>Team management</h1>
          <p>
            Sales teams, their Team Lead and members. A Team Lead keeps their
            agent login and works only their own team. Leads go into a team from
            All leads (Move to team); an agent moving team leaves their leads in
            the old team&apos;s pool.
          </p>
        </div>
        <Button onClick={() => setDialog({ kind: "create" })}>New team</Button>
      </div>
      <div className="kpi-grid team-kpis">
        <KpiTile
          label="Teams"
          value={teams.filter((t) => t.active).length}
          icon={Network}
        />
        <KpiTile
          label="Agents in a team"
          value={agents.filter((a) => a.team_id).length}
          note={`${free.length} active agents in no team`}
          icon={UsersRound}
          tone="blue"
        />
        <KpiTile
          label="Company pool"
          value={company_pool}
          note="Leads in no team"
          icon={Inbox}
          tone="green"
          to="/leads?team=none"
        />
      </div>
      {teams.length === 0 && (
        <div className="panel empty-state">
          <p>No teams yet. Create one, choose its Team Lead and add agents.</p>
        </div>
      )}
      {teams.map((team) => (
        <TeamPanel
          key={team.id}
          team={team}
          free={free}
          perf={perf.data?.agents}
          onDialog={setDialog}
          onDone={done}
        />
      ))}
      {dialog?.kind === "create" && (
        <TeamDialog free={free} onClose={() => setDialog(null)} onDone={done} />
      )}
      {dialog?.kind === "rename" && (
        <TeamDialog
          team={dialog.team}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
      {dialog?.kind === "move" && (
        <MoveDialog
          member={dialog.member}
          team={dialog.team}
          teams={teams.filter((t) => t.active && t.id !== dialog.team.id)}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
      {dialog?.kind === "confirm" && (
        <ConfirmDialog
          {...dialog}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
    </>
  );
}

function TeamPanel({ team, free, perf, onDialog, onDone }) {
  const [adding, setAdding] = useState(""),
    [showHistory, setShowHistory] = useState(false);
  const ids = new Set(team.members.map((m) => m.agent_id));
  const rows = (perf || []).filter((r) => ids.has(r.agent_id));
  const leadChoices = [
    ...activeOnly(team.members),
    ...free.map((a) => ({ ...a, agent_id: a.id })),
  ];
  const setLead = (agent) =>
    onDialog({
      kind: "confirm",
      title: "Change Team Lead",
      text: agent
        ? `Make ${leadChoices.find((x) => x.agent_id === agent)?.name} the Team Lead of ${team.name}? ${team.lead ? `${team.lead.name} stays a member and loses Team Lead access at once.` : ""}`
        : `Remove ${team.lead?.name} as Team Lead of ${team.name}? They stay a member and lose Team Lead access at once.`,
      path: `/teams/${team.id}/lead`,
      method: "PUT",
      body: { agent_id: agent || null },
      message: "Team Lead changed",
    });
  return (
    <section className={`panel team-panel${team.active ? "" : " inactive"}`}>
      <div className="panel-heading team-heading">
        <h2>
          {team.name}
          {!team.active && <span className="badge"> Inactive</span>}
        </h2>
        <div className="team-actions">
          <Link
            className="button fx-btn secondary"
            to={`/leads?team=${team.id}`}
          >
            Open team leads
          </Link>
          <Button
            variant="secondary"
            onClick={() => onDialog({ kind: "rename", team })}
          >
            Rename
          </Button>
          <Button
            variant="secondary"
            onClick={() =>
              onDialog({
                kind: "confirm",
                title: team.active ? "Deactivate team" : "Reactivate team",
                text: team.active
                  ? `Deactivate ${team.name}? Its members leave the team (kept in its history) and it has no Team Lead. A team with leads cannot be deactivated: move them first.`
                  : `Reactivate ${team.name}? Then choose its Team Lead and members again.`,
                path: `/teams/${team.id}`,
                method: "PATCH",
                body: { active: !team.active },
                message: team.active ? "Team deactivated" : "Team reactivated",
              })
            }
          >
            {team.active ? "Deactivate" : "Reactivate"}
          </Button>
        </div>
      </div>
      <div className="team-facts">
        <span>
          <b>{team.leads.allocated}</b> leads in the team
        </span>
        <span>
          <b>{team.leads.assigned}</b> with members
        </span>
        <span>
          <b>{team.leads.waiting}</b> in the team&apos;s pool
        </span>
        {rows.length > 0 && (
          <span title="Last 30 days, from Team performance">
            Last 30 days: <b>{sumOf(rows, "calls")}</b> calls,{" "}
            <b>{sumOf(rows, "answered")}</b> answered,{" "}
            <b>{sumOf(rows, "interested")}</b> interested
          </span>
        )}
      </div>
      {team.leads.conflicts > 0 && (
        <div className="team-warning" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          {team.leads.conflicts} of this team&apos;s leads are with an agent who
          can no longer work them. Give them to a member from All leads:
          <ul>
            {team.conflicts.map((c) => (
              <li key={c.id}>
                <Link to={`/leads/${c.id}`}>
                  HD-{String(c.lead_no).padStart(6, "0")}
                </Link>{" "}
                {c.name}: {c.owner} ({c.reason})
              </li>
            ))}
          </ul>
        </div>
      )}
      {team.active && (
        <div className="toolbar team-toolbar">
          <label>
            Team Lead
            <select
              value={team.lead?.id || ""}
              onChange={(e) => setLead(e.target.value)}
            >
              <option value="">No Team Lead</option>
              {leadChoices
                .filter((m) => m.active !== false)
                .map((m) => (
                  <option key={m.agent_id} value={m.agent_id}>
                    {m.name}
                    {ids.has(m.agent_id) ? "" : " (joins the team)"}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Add agent
            <select value={adding} onChange={(e) => setAdding(e.target.value)}>
              <option value="">Choose an agent in no team</option>
              {free.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} (UID {a.uid})
                </option>
              ))}
            </select>
          </label>
          <Button
            disabled={!adding}
            onClick={async () => {
              try {
                await api(`/teams/${team.id}/members`, {
                  method: "POST",
                  body: { agent_id: adding },
                });
                setAdding("");
                onDone("Agent added");
              } catch (e) {
                onDone(e.message);
              }
            }}
          >
            Add
          </Button>
        </div>
      )}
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
          { key: "uid", label: "UID" },
          { key: "leads", label: "Leads in team" },
          {
            key: "joined_at",
            label: "Member since",
            render: (m) => day(m.joined_at),
          },
          {
            key: "actions",
            label: "",
            render: (m) => (
              <Button
                variant="secondary"
                onClick={() => onDialog({ kind: "move", member: m, team })}
              >
                Move or remove
              </Button>
            ),
          },
        ]}
        rows={activeOnly(team.members).map((m) => ({ ...m, id: m.agent_id }))}
        empty="No members yet."
      />
      <button
        type="button"
        className="link-button"
        aria-expanded={showHistory}
        onClick={() => setShowHistory((v) => !v)}
      >
        Membership history ({team.history.length})
      </button>
      {showHistory && (
        <ul className="team-history">
          {team.history.length === 0 && <li>No one has left this team.</li>}
          {team.history.map((h) => (
            <li key={h.id}>
              {h.name} (UID {h.uid}): {day(h.joined_at)} to {day(h.left_at)}
              {h.moved_to ? `, moved to ${h.moved_to}` : ", left the team"}
              {h.removed_by ? ` by ${h.removed_by}` : ""}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TeamDialog({ team, free = [], onClose, onDone }) {
  const [name, setName] = useState(team?.name || ""),
    [lead, setLead] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (team)
        await api(`/teams/${team.id}`, { method: "PATCH", body: { name } });
      else
        await api("/teams", {
          method: "POST",
          body: { name, lead_id: lead || null },
        });
      onDone(team ? "Team renamed" : "Team created");
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }
  return (
    <Modal
      title={team ? "Rename team" : "New team"}
      onClose={() => !busy && onClose()}
    >
      <form onSubmit={save}>
        <ErrorBox error={error} />
        <label>
          Team name
          <input
            value={name}
            minLength={2}
            maxLength={60}
            required
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {!team && (
          <label>
            Team Lead (optional)
            <select value={lead} onChange={(e) => setLead(e.target.value)}>
              <option value="">Choose later</option>
              {free.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} (UID {a.uid})
                </option>
              ))}
            </select>
          </label>
        )}
        <footer>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button disabled={busy || name.trim().length < 2}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}

// Move an agent to another team or out of their team: the database's
// preview first (what happens to their leads), then the confirmed move with
// the preview's token, refused if anything changed meanwhile.
function MoveDialog({ member, team, teams, onClose, onDone }) {
  const [to, setTo] = useState(""),
    [preview, setPreview] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function run(apply) {
    setBusy(true);
    setError("");
    try {
      const r = await api(`/teams/members/${member.agent_id}/move`, {
        method: "POST",
        body: {
          to_team_id: to || null,
          apply,
          ...(apply ? { token: preview.token } : {}),
        },
      });
      if (apply)
        return onDone(to ? "Agent moved" : "Agent removed from the team");
      setPreview(r);
    } catch (e) {
      setError(e.message);
      setPreview(null);
    }
    setBusy(false);
  }
  return (
    <Modal title={`Move ${member.name}`} onClose={() => !busy && onClose()}>
      <ErrorBox error={error} />
      <label>
        Move to
        <select
          value={to}
          onChange={(e) => {
            setTo(e.target.value);
            setPreview(null);
          }}
        >
          <option value="">No team (remove from {team.name})</option>
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </label>
      {preview && (
        <div className="team-preview" role="status">
          <p>
            <b>{preview.release}</b> of their leads in {team.name} go back to{" "}
            {team.name}&apos;s pool and stay in {team.name}.{" "}
            <b>{preview.other_leads}</b> leads outside the team stay with them.
          </p>
          {preview.was_lead && (
            <p className="team-warning">
              They are {team.name}&apos;s Team Lead: the team will have no Team
              Lead until you choose one.
            </p>
          )}
          {preview.protected_count > 0 && (
            <div className="team-warning" role="alert">
              {preview.protected_count} of their leads in {team.name} are being
              worked on. Give them to another member from All leads first:
              <ul>
                {preview.protected.map((p) => (
                  <li key={p.id}>
                    HD-{String(p.lead_no).padStart(6, "0")} {p.name}: {p.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <footer>
        <Button variant="secondary" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        {preview ? (
          <Button
            disabled={busy || preview.protected_count > 0}
            onClick={() => run(true)}
          >
            {busy ? "Moving…" : "Confirm move"}
          </Button>
        ) : (
          <Button disabled={busy} onClick={() => run(false)}>
            {busy ? "Checking…" : "Review the move"}
          </Button>
        )}
      </footer>
    </Modal>
  );
}

function ConfirmDialog({
  title,
  text,
  path,
  method,
  body,
  message,
  onClose,
  onDone,
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <Modal title={title} onClose={() => !busy && onClose()}>
      <ErrorBox error={error} />
      <p>{text}</p>
      <footer>
        <Button variant="secondary" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError("");
            try {
              await api(path, { method, body });
              onDone(message);
            } catch (e) {
              setError(e.message);
              setBusy(false);
            }
          }}
        >
          {busy ? "Saving…" : "Confirm"}
        </Button>
      </footer>
    </Modal>
  );
}
