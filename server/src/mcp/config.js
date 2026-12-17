// Claude connector settings (remote MCP server, update 106). Off unless
// MCP_ENABLED=true. Every address is built from MCP_PUBLIC_URL, the CRM's
// own public origin (https://hdmarketing.tech in production; the local Vite
// site, http://localhost:5173, in development), so nothing depends on the
// Host header a request claims.
export const SCOPES = {
  "crm.read":
    "Read CRM reports: agents, calls, KPIs, leads, follow-ups, site visits, deals, Auto Assign, Auto Shuffle, teams and attendance",
  "payroll.read":
    "Read salary & payroll totals (only when ticked on the approval page)",
};
// Claude's hosted callback, and the one Anthropic says it may move to.
const CLAUDE_CALLBACKS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];
// Roles that may connect Claude. Version 1: administrators only (every
// report tool reads company-wide figures; the database refuses anyone else
// too). Team leads would need team-scoped tools first.
export const CONNECT_ROLES = ["admin"];
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

function origin(value, local) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const loopback = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) return null;
  if (local && !loopback) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  return url.origin;
}
const whole = (value, fallback, min, max, name) => {
  const n = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
};

// LOCAL_DEV_ONLY: the connector may only describe a local address, so a
// local CRM can never present itself as the production one.
export function mcpLocalProblems(env = process.env) {
  if (env.MCP_ENABLED !== "true") return [];
  return origin(env.MCP_PUBLIC_URL, true)
    ? []
    : ["MCP_PUBLIC_URL must be a local address (http://localhost:5173)"];
}

export function mcpConfig(env = process.env) {
  if (env.MCP_ENABLED !== "true") return { enabled: false };
  const local = env.LOCAL_DEV_ONLY === "true";
  const publicUrl = origin(env.MCP_PUBLIC_URL, local);
  if (!publicUrl)
    throw new Error(
      local
        ? "MCP_PUBLIC_URL must be a local address (http://localhost:5173) while LOCAL_DEV_ONLY=true."
        : "MCP_PUBLIC_URL must be the CRM's https origin, such as https://hdmarketing.tech (no path).",
    );
  const redirectUris = (env.MCP_REDIRECT_URIS || CLAUDE_CALLBACKS.join(","))
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  for (const uri of redirectUris) {
    let url;
    try {
      url = new URL(uri);
    } catch {
      url = null;
    }
    if (
      !url ||
      url.hash ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))
      )
    )
      throw new Error(
        "MCP_REDIRECT_URIS must list https callback addresses (or http://localhost ones).",
      );
  }
  const url = new URL(publicUrl);
  return {
    enabled: true,
    publicUrl,
    host: url.host,
    protocol: url.protocol.replace(":", ""),
    issuer: publicUrl + "/api/mcp/oauth",
    issuerPath: "/api/mcp/oauth",
    resource: publicUrl + "/api/mcp",
    // Reachable through the existing /api/ proxy; the RFC 9728 well-known
    // address serves the same document when Nginx forwards it.
    resourceMetadataUrl:
      publicUrl + "/api/mcp/.well-known/oauth-protected-resource",
    consentUrl: publicUrl + "/connect/claude",
    redirectUris: new Set(redirectUris),
    // Claude Code and the MCP Inspector call back on a loopback port.
    loopbackRedirects: env.MCP_ALLOW_LOOPBACK_REDIRECTS === "true",
    accessTokenSeconds:
      60 *
      whole(
        env.MCP_ACCESS_TOKEN_MINUTES,
        60,
        5,
        60,
        "MCP_ACCESS_TOKEN_MINUTES",
      ),
    connectionDays: whole(
      env.MCP_CONNECTION_DAYS,
      30,
      1,
      90,
      "MCP_CONNECTION_DAYS",
    ),
  };
}

// A redirect address a registering client may use: Claude's callbacks, or
// (only when allowed) a loopback /callback on any port.
export function redirectAllowed(config, uri) {
  if (config.redirectUris.has(uri)) return true;
  if (!config.loopbackRedirects) return false;
  try {
    const url = new URL(uri);
    return (
      url.protocol === "http:" &&
      LOCAL_HOSTS.has(url.hostname) &&
      url.pathname === "/callback" &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}
