import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Copy,
  KeyRound,
  Lock,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Workflow,
} from "lucide-react";
import { api, date } from "../../lib/api";
import {
  Button,
  ErrorBox,
  Loader,
  Modal,
  Table,
  useToast,
} from "../../components/common/UI";
import "../../styles/connectors.css";

// Claude connector → n8n tab (update 113). Separate from the Claude
// connector: n8n on or off, the areas it may read (all off at first),
// access keys and n8n's activity. Allowing payroll asks for the Accounts PIN.
const events = {
  tool_call: "Report",
  key_refused: "Access refused",
  settings_changed: "Settings changed",
  key_created: "Key created",
  key_rotated: "Key rotated",
  key_revoked: "Key revoked",
};
const statusNames = { active: "Active", expired: "Expired", revoked: "Revoked" };
const argsText = (args) =>
  args && typeof args === "object" && Object.keys(args).length
    ? Object.entries(args)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
        .join(" · ")
    : "—";
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

function copy(text, toast) {
  navigator.clipboard
    ?.writeText(text)
    .then(() => toast("Copied."))
    .catch(() => toast("Copy failed: select the text and copy it."));
}

export default function N8nConnector() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const overview = useQuery({
    queryKey: ["n8n-connector"],
    queryFn: ({ signal }) => api("/admin/n8n", { signal }),
  });
  const d = overview.data;
  const activity = useQuery({
    queryKey: ["n8n-connector", "activity"],
    queryFn: ({ signal }) => api("/admin/n8n/activity?limit=100", { signal }),
    enabled: Boolean(d?.server_enabled),
    refetchInterval: 60000,
  });
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["n8n-connector"] });

  // ------------------------------------------------------------ switches
  const [draft, setDraft] = useState(null);
  useEffect(() => {
    if (d?.server_enabled)
      setDraft({
        enabled: d.enabled,
        areas: d.areas,
        payroll_employees: d.payroll_employees,
      });
    // Reset only when the saved settings change (a new version), not on
    // every refetch, so unsaved switches survive a window refocus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.server_enabled, d?.version]);
  const changed =
    draft &&
    d &&
    (draft.enabled !== d.enabled ||
      !sameSet(draft.areas, d.areas) ||
      draft.payroll_employees !== d.payroll_employees);
  const [pin, setPin] = useState(null);
  const save = useMutation({
    mutationFn: ({ unlock } = {}) =>
      api("/admin/n8n/settings", {
        method: "PUT",
        body: {
          enabled: draft.enabled,
          areas: draft.areas,
          payroll_employees:
            draft.areas.includes("payroll") && draft.payroll_employees,
          version: d.version,
        },
        ...(unlock ? { headers: { "X-Accounts-Unlock": unlock } } : {}),
      }),
    onSuccess: () => {
      setPin(null);
      toast("n8n access saved. It applies to n8n's next request.");
      refresh();
    },
    onError: (error) => {
      if (error.code === "ACCOUNTS_UNLOCK_REQUIRED")
        setPin({ value: "", error: null });
    },
  });
  const unlock = useMutation({
    mutationFn: (value) =>
      api("/account-security/unlock", { method: "POST", body: { pin: value } }),
    onSuccess: (result) => save.mutate({ unlock: result.token }),
  });
  const toggleArea = (key) =>
    setDraft((s) => ({
      ...s,
      areas: s.areas.includes(key)
        ? s.areas.filter((a) => a !== key)
        : [...s.areas, key],
      ...(key === "payroll" && s.areas.includes("payroll")
        ? { payroll_employees: false }
        : {}),
    }));

  // ---------------------------------------------------------------- keys
  const [creating, setCreating] = useState(null);
  const [shown, setShown] = useState(null);
  const [revoking, setRevoking] = useState(null);
  const create = useMutation({
    mutationFn: (form) =>
      api("/admin/n8n/keys", {
        method: "POST",
        body: {
          label: form.label,
          days: Number(form.days),
          allowed_ips: form.addresses
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        },
      }),
    onSuccess: (result) => {
      setCreating(null);
      setShown(result);
      refresh();
    },
  });
  const rotate = useMutation({
    mutationFn: (key) =>
      api(`/admin/n8n/keys/${encodeURIComponent(key.id)}/rotate`, {
        method: "POST",
      }),
    onSuccess: (result) => {
      setShown({ ...result, rotated: true });
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (key) =>
      api(`/admin/n8n/keys/${encodeURIComponent(key.id)}/revoke`, {
        method: "POST",
      }),
    onSuccess: () => {
      setRevoking(null);
      toast("The key was revoked. n8n can no longer use it.");
      refresh();
    },
  });
  const activeKeys = useMemo(
    () => (d?.keys ?? []).filter((k) => k.status === "active").length,
    [d?.keys],
  );

  if (overview.isPending) return <Loader variant="cards" />;
  if (overview.error) return <ErrorBox error={overview.error} />;
  if (!d.server_enabled)
    return (
      <section className="panel">
        <h2>
          <PlugZap size={18} aria-hidden="true" /> Not switched on
        </h2>
        <p>
          The n8n connector is off on this CRM server. It is switched on only as
          part of an approved release.
        </p>
      </section>
    );
  return (
    <div className="n8n-connector">
      <section className="panel">
        <h2>
          <Workflow size={18} aria-hidden="true" /> Connect n8n
        </h2>
        <p>
          n8n reads CRM reports through its HTTP Request node (the API
          address) or its MCP Client node (the MCP address; MCP Client Tool
          for an AI Agent). It reads only the areas you switch on below, acts
          as the administrator who created its key, and cannot change
          anything. Customer names, phone numbers and payroll are never shared
          through the API.
        </p>
        {[
          ["API address", d.api_url],
          ["MCP address", d.server_url],
        ].map(([label, url]) => (
          <div className="n8n-address" key={label}>
            <span>{label}</span>
            <code>{url}</code>
            <Button
              variant="secondary"
              onClick={() => copy(url, toast)}
              aria-label={`Copy the ${label}`}
            >
              <Copy size={16} aria-hidden="true" /> Copy
            </Button>
          </div>
        ))}
        <ol>
          <li>Create an access key below and copy it (it is shown once).</li>
          <li>
            In n8n, either add an HTTP Request node (GET the API address
            followed by a report, for example /agents; Authentication: Bearer,
            with the key), or an MCP Client node (Server Transport: HTTP
            Streamable; MCP Endpoint URL: the MCP address; Authentication:
            Bearer, with the key).
          </li>
          <li>Switch n8n on and choose what it may read, then save.</li>
        </ol>
      </section>

      <section className="panel" aria-labelledby="n8n-access-title">
        <h2 id="n8n-access-title">
          <ShieldCheck size={18} aria-hidden="true" /> n8n access
        </h2>
        <ErrorBox error={save.error?.code === "ACCOUNTS_UNLOCK_REQUIRED" ? null : save.error} />
        {draft && (
          <>
            <label className="n8n-switch n8n-switch--main">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
              />
              <span>
                <strong>n8n access {draft.enabled ? "on" : "off"}</strong>
                <small>
                  Off stops every n8n request at once, whatever is allowed below.
                </small>
              </span>
            </label>
            <h3>What n8n can read</h3>
            <div className="n8n-areas">
              {d.catalog.map((area) => (
                <div key={area.key} className="n8n-area">
                  <label className="n8n-switch">
                    <input
                      type="checkbox"
                      checked={draft.areas.includes(area.key)}
                      onChange={() => toggleArea(area.key)}
                      aria-describedby={`n8n-area-${area.key}`}
                    />
                    <span>
                      <strong>
                        {area.key === "payroll" && (
                          <Lock size={14} aria-hidden="true" />
                        )}{" "}
                        {area.label}
                      </strong>
                      <small id={`n8n-area-${area.key}`}>
                        {area.description}
                      </small>
                      <small className="n8n-reports">
                        {area.reports.join(" · ")}
                      </small>
                    </span>
                  </label>
                  {area.key === "payroll" && draft.areas.includes("payroll") && (
                    <label className="n8n-switch n8n-switch--nested">
                      <input
                        type="checkbox"
                        checked={draft.payroll_employees}
                        onChange={(e) =>
                          setDraft({ ...draft, payroll_employees: e.target.checked })
                        }
                      />
                      <span>
                        <strong>Include each employee's figures</strong>
                        <small>
                          Otherwise n8n gets the month's status and totals only.
                        </small>
                      </span>
                    </label>
                  )}
                </div>
              ))}
            </div>
            <div className="actions">
              <Button
                variant="secondary"
                disabled={!changed || save.isPending}
                onClick={() =>
                  setDraft({
                    enabled: d.enabled,
                    areas: d.areas,
                    payroll_employees: d.payroll_employees,
                  })
                }
              >
                Undo changes
              </Button>
              <Button
                disabled={!changed || save.isPending}
                onClick={() => save.mutate({})}
              >
                {save.isPending ? "Saving…" : "Save n8n access"}
              </Button>
            </div>
            {d.updated_by_name && (
              <p className="n8n-muted">
                Last changed by {d.updated_by_name}, {date(d.updated_at)}.
              </p>
            )}
          </>
        )}
      </section>

      <section className="panel">
        <div className="n8n-panel-head">
          <h2>
            <KeyRound size={18} aria-hidden="true" /> Access keys
          </h2>
          <Button
            onClick={() =>
              setCreating({ label: "n8n server", days: "90", addresses: "" })
            }
            disabled={activeKeys >= 3}
          >
            <KeyRound size={16} aria-hidden="true" /> Create key
          </Button>
        </div>
        <ErrorBox error={rotate.error} />
        <Table
          rows={d.keys}
          empty="No access key yet. Create one for your n8n server."
          columns={[
            { key: "label", label: "Name" },
            {
              key: "hint",
              label: "Key",
              render: (r) => <code className="n8n-nowrap">{r.hint}…</code>,
            },
            {
              key: "status",
              label: "Status",
              render: (r) => (
                <span className="n8n-nowrap">
                  {statusNames[r.status] ?? r.status}
                </span>
              ),
            },
            { key: "created_by_name", label: "Created by" },
            {
              key: "expires_at",
              label: "Expires",
              render: (r) => date(r.expires_at),
            },
            {
              key: "allowed_ips",
              label: "Addresses",
              render: (r) =>
                r.allowed_ips?.length ? r.allowed_ips.join(", ") : "Any",
            },
            {
              key: "last_used_at",
              label: "Last used",
              render: (r) => date(r.last_used_at),
            },
            { key: "calls_7_days", label: "Reports (7 days)" },
            {
              key: "actions",
              label: "",
              render: (r) =>
                r.status === "active" ? (
                  <span className="n8n-key-actions">
                    <Button
                      variant="secondary"
                      disabled={rotate.isPending}
                      onClick={() => rotate.mutate(r)}
                      aria-label={`Rotate key ${r.label}`}
                    >
                      <RefreshCw size={16} aria-hidden="true" /> Rotate
                    </Button>
                    <Button
                      variant="danger"
                      onClick={() => setRevoking(r)}
                      aria-label={`Revoke key ${r.label}`}
                    >
                      <Trash2 size={16} aria-hidden="true" /> Revoke
                    </Button>
                  </span>
                ) : null,
            },
          ]}
        />
      </section>

      <section className="panel">
        <h2>Recent n8n activity</h2>
        <ErrorBox error={activity.error} />
        {activity.isPending ? (
          <Loader variant="table" />
        ) : (
          <Table
            rows={activity.data || []}
            empty="No n8n activity yet."
            columns={[
              { key: "at", label: "Time", render: (r) => date(r.at) },
              {
                key: "event",
                label: "Event",
                render: (r) => events[r.event] ?? r.event,
              },
              {
                key: "key_label",
                label: "Key",
                render: (r) => r.key_label || "—",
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
                    ? r.event === "tool_call"
                      ? "Answered"
                      : r.detail || "Done"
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

      {creating && (
        <Modal
          title="Create an n8n access key"
          subtitle="The key is shown once. It reads as you, only the areas switched on."
          onClose={() => !create.isPending && setCreating(null)}
        >
          <form
            className="n8n-form"
            onSubmit={(e) => {
              e.preventDefault();
              create.mutate(creating);
            }}
          >
            <ErrorBox error={create.error} />
            <label>
              Name
              <input
                value={creating.label}
                maxLength={60}
                required
                onChange={(e) => setCreating({ ...creating, label: e.target.value })}
              />
            </label>
            <label>
              Valid for
              <select
                value={creating.days}
                onChange={(e) => setCreating({ ...creating, days: e.target.value })}
              >
                <option value="30">30 days</option>
                <option value="90">90 days</option>
                <option value="180">180 days</option>
              </select>
            </label>
            <label>
              Only from these addresses (optional)
              <textarea
                rows={2}
                placeholder="Your n8n server's address, such as 203.0.113.7"
                value={creating.addresses}
                onChange={(e) =>
                  setCreating({ ...creating, addresses: e.target.value })
                }
              />
            </label>
            <div className="actions">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setCreating(null)}
                disabled={create.isPending}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={create.isPending}>
                {create.isPending ? "Creating…" : "Create key"}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {shown && (
        <Modal
          title={shown.rotated ? "New n8n access key" : "n8n access key created"}
          subtitle="Copy it now: the CRM never shows it again."
          onClose={() => setShown(null)}
        >
          <div className="n8n-key-once">
            <code data-testid="n8n-key">{shown.key}</code>
            <Button variant="secondary" onClick={() => copy(shown.key, toast)}>
              <Copy size={16} aria-hidden="true" /> Copy key
            </Button>
          </div>
          <p>
            In n8n, create a Bearer credential with this key and use it in the
            HTTP Request or MCP Client node. It expires {date(shown.expires_at)}.
            {shown.rotated &&
              ` The old key keeps working until ${date(shown.old_key_until)} so you can update n8n.`}
          </p>
          <div className="actions">
            <Button onClick={() => setShown(null)}>I have copied it</Button>
          </div>
        </Modal>
      )}

      {revoking && (
        <Modal
          title="Revoke this key?"
          subtitle={`n8n can no longer use "${revoking.label}", from now on.`}
          onClose={() => !revoke.isPending && setRevoking(null)}
        >
          <ErrorBox error={revoke.error} />
          <div className="actions">
            <Button
              variant="secondary"
              onClick={() => setRevoking(null)}
              disabled={revoke.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={revoke.isPending}
              onClick={() => revoke.mutate(revoking)}
            >
              Revoke
            </Button>
          </div>
        </Modal>
      )}

      {pin && (
        <Modal
          title="Enter your Accounts PIN"
          subtitle="Allowing payroll for n8n needs your Accounts PIN."
          onClose={() => !unlock.isPending && !save.isPending && setPin(null)}
        >
          <form
            className="n8n-form"
            onSubmit={(e) => {
              e.preventDefault();
              unlock.mutate(pin.value);
            }}
          >
            <ErrorBox error={unlock.error || (save.error?.code === "ACCOUNTS_UNLOCK_REQUIRED" ? null : save.error)} />
            <label>
              Accounts PIN
              <input
                type="password"
                inputMode="numeric"
                autoComplete="off"
                pattern="\d{4}"
                maxLength={4}
                required
                value={pin.value}
                onChange={(e) =>
                  setPin({ ...pin, value: e.target.value.replace(/\D/g, "") })
                }
              />
            </label>
            <div className="actions">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setPin(null)}
                disabled={unlock.isPending || save.isPending}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={pin.value.length !== 4 || unlock.isPending || save.isPending}
              >
                Allow payroll
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
