// The Claude connector (update 106): the approval page's helpers.
import { api } from "./api";

// After signing in, the CRM returns to the approval page that sent the
// person to sign in (for 15 minutes, in this browser tab only). Only that
// page is accepted as a return address.
const RETURN_KEY = "hd:after-login";
const RETURN_PATH =
  /^\/connect\/claude\?(request=[A-Za-z0-9_-]{1,64}|expired=1)$/;
const RETURN_MINUTES = 15;
export const safeReturnPath = (value) =>
  typeof value === "string" && RETURN_PATH.test(value) ? value : null;
export function rememberReturn(path, now = Date.now()) {
  try {
    if (safeReturnPath(path))
      sessionStorage.setItem(RETURN_KEY, JSON.stringify({ path, at: now }));
  } catch {
    // Without session storage the person simply lands on the overview.
  }
}
// Read without removing (sign-in may render more than once); the approval
// page clears it once it opens.
export function returnPath(now = Date.now()) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(RETURN_KEY) || "null");
    return saved && now - saved.at < RETURN_MINUTES * 60000
      ? safeReturnPath(saved.path)
      : null;
  } catch {
    return null;
  }
}
export function clearReturn() {
  try {
    sessionStorage.removeItem(RETURN_KEY);
  } catch {
    // Nothing saved.
  }
}

export const scopeText = {
  "crm.read":
    "Read CRM reports: agents, calls, Daily KPIs, leads by number, follow-ups, site visits, deals, Auto Assign, Auto Shuffle, teams and attendance.",
  "payroll.read": "Read salary & payroll totals.",
};

const interaction = (uid) =>
  `/mcp/oauth/interaction/${encodeURIComponent(uid)}`;
export const connectionDetails = (uid, signal) =>
  api(interaction(uid) + "/details", { signal });
// Only the CRM's own authorization address may follow an answer, so a
// tampered response cannot send the browser anywhere else.
function next(result) {
  const url = new URL(result?.redirect_to ?? "", window.location.origin);
  if (
    url.origin !== window.location.origin ||
    !url.pathname.startsWith("/api/mcp/oauth/authorize/")
  )
    throw new Error(
      "The CRM gave an unexpected address. Start again from Claude.",
    );
  return url.href;
}
export async function approveConnection(uid, { payroll }) {
  return next(
    await api(interaction(uid) + "/approve", {
      method: "POST",
      body: { payroll: Boolean(payroll) },
    }),
  );
}
export async function refuseConnection(uid) {
  return next(
    await api(interaction(uid) + "/deny", { method: "POST", body: {} }),
  );
}
