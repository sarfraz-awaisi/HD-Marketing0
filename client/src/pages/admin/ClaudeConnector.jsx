import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, PlugZap, Unplug, Workflow } from "lucide-react";
import { api, date } from "../../lib/api";
import {
  Button,
  ErrorBox,
  Loader,
  Modal,
  Table,
  useToast,
} from "../../components/common/UI";
import N8nConnector from "./N8nConnector";
import "../../styles/connectors.css";

// Administration → Claude connector (update 106): connecting Claude.ai,
// who has connected, what Claude asked, and Disconnect. Its n8n tab (update
// 113) is a separate connector with its own keys and switches.
const events = {
  connected: "Connected",
  disconnected: "Disconnected",
  consent_refused: "Approval refused",
  tool_call: "Report",
  tool_refused: "Report refused",
  token_refused: "Access refused",
};
const scopeNames = {
  "crm.read": "CRM reports",
  "payroll.read": "Salary & payroll",
};
// The arguments Claude chose for a report, as short text.
export const argsText = (args) =>
  args && typeof args === "object" && Object.keys(args).length
    ? Object.entries(args)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
        .join(" · ")
    : "—";
const TABS = [
  ["claude", "Claude", Bot],
  ["n8n", "n8n", Workflow],
];
export default function ClaudeConnector() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "n8n" ? "n8n" : "claude";
  return (
    <>
      <div className="connector-tabs" role="tablist" aria-label="Connectors">
        {TABS.map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={tab === key ? "active" : ""}
            onClick={() => setParams(key === "n8n" ? { tab: "n8n" } : {})}
          >
            <Icon size={16} aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
      {tab === "n8n" ? (
        <>
          <div className="page-heading">
            <div>
              <span className="eyebrow">CRM REPORTS FOR N8N WORKFLOWS</span>
              <h1>n8n connector</h1>
              <p>
                n8n reads the CRM reports you allow, read-only. It is separate
                from the Claude connector: its own key, switches and activity.
              </p>
            </div>
          </div>
          <N8nConnector />
        </>
      ) : (
        <ClaudeTab />
      )}
    </>
  );
}
function ClaudeTab() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [ending, setEnding] = useState(null);
  const overview = useQuery({
    queryKey: ["claude-connector"],
    queryFn: ({ signal }) => api("/admin/claude", { signal }),
  });
  const activity = useQuery({
    queryKey: ["claude-connector", "activity"],
    queryFn: ({ signal }) =>
      api("/admin/claude/activity?limit=100", { signal }),
    enabled: Boolean(overview.data?.enabled),
    refetchInterval: 60000,
  });
  const disconnect = useMutation({
    mutationFn: (grant) =>
      api(`/admin/claude/connections/${encodeURIComponent(grant)}/disconnect`, {
        method: "POST",
      }),
    onSuccess: () => {
      setEnding(null);
      toast("Claude was disconnected. It must be approved again to reconnect.");
      queryClient.invalidateQueries({ queryKey: ["claude-connector"] });
    },
  });
  const d = overview.data;
  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">ASK CLAUDE ABOUT THE CRM</span>
          <h1>Claude connector</h1>
          <p>
            Administrators can connect Claude.ai to read CRM reports. Claude
            reads as the person who connected it and cannot change anything.
          </p>
        </div>
      </div>
      <ErrorBox error={overview.error} />
      {overview.isPending ? (
        <Loader variant="cards" />
      ) : d && !d.enabled ? (
        <section className="panel">
          <h2>
            <PlugZap size={18} aria-hidden="true" /> Not switched on
          </h2>
          <p>
            The Claude connector is off on this CRM server. It is switched on
            only as part of an approved release.
          </p>
        </section>
      ) : d ? (
        <>
          <section className="panel">
            <h2>
              <Bot size={18} aria-hidden="true" /> Connect Claude
            </h2>
            <ol>
              <li>
                In Claude, open Settings → Connectors → Add custom connector.
              </li>
              <li>
                Name it HD Marketing CRM and enter this address:{" "}
                <code>{d.server_url}</code>
              </li>
              <li>
                Choose Connect. Claude opens this CRM: sign in if asked, check
                the request and approve it. Salary & payroll is only shared if
                you tick it.
              </li>
            </ol>
            <p>
              A connection lasts up to {d.connection_days} days. Disabling an
              account or changing its role disconnects it at once.
            </p>
          </section>
          <section className="panel">
            <h2>Connections</h2>
            <Table
              rows={d.connections.map((c) => ({ ...c, id: c.grant_id }))}
              empty="Nobody has connected Claude."
              columns={[
                { key: "user_name", label: "Connected by" },
                { key: "client_name", label: "App" },
                {
                  key: "scopes",
                  label: "Can read",
                  render: (r) =>
                    r.scopes.map((s) => scopeNames[s] ?? s).join(", ") || "—",
                },
                {
                  key: "connected_at",
                  label: "Connected",
                  render: (r) => date(r.connected_at),
                },
                {
                  key: "last_used_at",
                  label: "Last report",
                  render: (r) => date(r.last_used_at),
                },
                { key: "calls_7_days", label: "Reports (7 days)" },
                {
                  key: "expires_at",
                  label: "Ends",
                  render: (r) => date(r.expires_at),
                },
                {
                  key: "actions",
                  label: "",
                  render: (r) => (
                    <Button
                      variant="danger"
                      onClick={() => setEnding(r)}
                      aria-label={`Disconnect ${r.user_name}'s ${r.client_name}`}
                    >
                      <Unplug size={16} aria-hidden="true" /> Disconnect
                    </Button>
                  ),
                },
              ]}
            />
          </section>
          <section className="panel">
            <h2>Recent activity</h2>
            <ErrorBox error={activity.error} />
            {activity.isPending ? (
              <Loader variant="table" />
            ) : (
              <Table
                rows={activity.data || []}
                empty="No Claude activity yet."
                columns={[
                  { key: "at", label: "Time", render: (r) => date(r.at) },
                  { key: "user_name", label: "Person" },
                  {
                    key: "event",
                    label: "Event",
                    render: (r) => events[r.event] ?? r.event,
                  },
                  {
                    key: "tool",
                    label: "Report",
                    render: (r) => r.tool || "—",
                  },
                  {
                    key: "args",
                    label: "Asked for",
                    render: (r) => argsText(r.args),
                  },
                  {
                    key: "outcome",
                    label: "Result",
                    render: (r) =>
                      r.outcome === "ok"
                        ? "Answered"
                        : r.outcome === "refused"
                          ? "Refused" + (r.detail ? `: ${r.detail}` : "")
                          : "Failed",
                  },
                  {
                    key: "records",
                    label: "Rows",
                    render: (r) => r.records ?? "—",
                  },
                ]}
              />
            )}
          </section>
        </>
      ) : null}
      {ending && (
        <Modal
          title="Disconnect Claude?"
          subtitle={`${ending.user_name}'s ${ending.client_name} will lose access at once.`}
          onClose={() => !disconnect.isPending && setEnding(null)}
        >
          <ErrorBox error={disconnect.error} />
          <div className="actions">
            <Button
              variant="secondary"
              onClick={() => setEnding(null)}
              disabled={disconnect.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={disconnect.isPending}
              onClick={() => disconnect.mutate(ending.grant_id)}
            >
              Disconnect
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
