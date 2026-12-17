import { useEffect, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Bot, Eye, ShieldCheck, ShieldOff } from "lucide-react";
import { useAuth } from "../../context/AuthContext";
import { Button, ErrorBox, Loader } from "../../components/common/UI";
import {
  approveConnection,
  connectionDetails,
  refuseConnection,
  clearReturn,
  rememberReturn,
  scopeText,
} from "../../lib/claudeConnect";

// Update 106: Claude.ai sends the person here to approve a connection to
// the CRM. They approve signed in as themselves; only administrators can
// connect in this version. Approving gives Claude read-only reports, never
// the ability to change anything.
export default function ConnectClaude() {
  const { user, loading } = useAuth();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const uid = params.get("request");
  const valid = Boolean(uid && /^[A-Za-z0-9_-]{1,64}$/.test(uid));
  const [payroll, setPayroll] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(null);
  const signedIn = Boolean(user && !user.mfa_required);
  useEffect(() => {
    if (signedIn) clearReturn();
  }, [signedIn]);
  const details = useQuery({
    queryKey: ["claude-connection", uid],
    queryFn: ({ signal }) => connectionDetails(uid, signal),
    enabled: signedIn && valid,
    retry: false,
    staleTime: Infinity,
  });
  if (loading) return <Loader variant="app" />;
  if (!signedIn) {
    rememberReturn(location.pathname + location.search);
    return <Navigate to="/login" replace />;
  }
  async function answer(approve) {
    setBusy(true);
    setError(null);
    try {
      const next = approve
        ? await approveConnection(uid, { payroll })
        : await refuseConnection(uid);
      window.location.assign(next);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }
  const d = details.data;
  const expired =
    !valid || params.get("expired") === "1" || details.error?.status === 410;
  return (
    <div className="login connect-claude">
      <section className="login-story">
        <div className="brand">
          <b>HD</b> MARKETING
        </div>
        <div>
          <span className="eyebrow">CLAUDE CONNECTOR</span>
          <h1>Ask Claude about your CRM.</h1>
          <p>
            Claude reads the same reports you see in the CRM, as you. It cannot
            change anything.
          </p>
        </div>
      </section>
      <section className="login-form">
        <span className="eyebrow">APPROVE A CONNECTION</span>
        <h2>Connect Claude</h2>
        {expired ? (
          <p role="status">
            This approval request has expired or was already used. Start again
            from Claude (Settings → Connectors).
          </p>
        ) : details.isPending ? (
          <Loader />
        ) : details.error ? (
          <ErrorBox error={details.error} />
        ) : (
          <>
            <p>
              <Bot size={18} aria-hidden="true" />{" "}
              <strong>{d.client_name}</strong> wants to read HD Marketing CRM
              reports as <strong>{d.user.name}</strong>
              {d.redirect_host ? (
                <>
                  {" "}
                  and will return to <strong>{d.redirect_host}</strong>
                </>
              ) : null}
              .
            </p>
            {d.allowed ? (
              <>
                <ul className="connect-claude-scopes">
                  <li>
                    <Eye size={16} aria-hidden="true" /> {scopeText["crm.read"]}
                  </li>
                  {d.scopes.includes("payroll.read") && (
                    <li>
                      <label>
                        <input
                          type="checkbox"
                          checked={payroll}
                          onChange={(e) => setPayroll(e.target.checked)}
                        />{" "}
                        Also allow salary & payroll totals (confidential; off
                        unless you tick it)
                      </label>
                    </li>
                  )}
                  <li>
                    <ShieldCheck size={16} aria-hidden="true" /> Read-only: no
                    edits, assignments, calls, messages or exports. Customer
                    names, phone numbers and notes are never shared; leads
                    appear by their CRM number.
                  </li>
                  <li>
                    <ShieldOff size={16} aria-hidden="true" /> Lasts up to{" "}
                    {d.connection_days} days. Disconnect any time in
                    Administration → Claude connector. Disabling your account or
                    changing its role disconnects it at once.
                  </li>
                </ul>
                <ErrorBox error={error} />
                <div className="connect-claude-actions">
                  <Button disabled={busy} onClick={() => answer(true)}>
                    Approve
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => answer(false)}
                  >
                    Deny
                  </Button>
                </div>
              </>
            ) : (
              <>
                <div role="alert" className="error">
                  {d.refusal}
                </div>
                <ErrorBox error={error} />
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => answer(false)}
                >
                  Return to Claude
                </Button>
              </>
            )}
          </>
        )}
      </section>
    </div>
  );
}
