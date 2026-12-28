// n8n connector settings (update 113). Separate from the Claude connector:
// off unless N8N_ENABLED=true, and its address comes from N8N_PUBLIC_URL, the
// CRM's own public origin (https://hdmarketing.tech in production; a local
// address in development), never from the Host header a request claims.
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

// LOCAL_DEV_ONLY: the n8n connector may only describe a local address, so a
// local CRM can never present itself as the production one.
export function n8nLocalProblems(env = process.env) {
  if (env.N8N_ENABLED !== "true") return [];
  return origin(env.N8N_PUBLIC_URL, true)
    ? []
    : ["N8N_PUBLIC_URL must be a local address (http://localhost:3001)"];
}

export function n8nConfig(env = process.env) {
  if (env.N8N_ENABLED !== "true") return { enabled: false };
  const local = env.LOCAL_DEV_ONLY === "true";
  const publicUrl = origin(env.N8N_PUBLIC_URL, local);
  if (!publicUrl)
    throw new Error(
      local
        ? "N8N_PUBLIC_URL must be a local address (http://localhost:3001) while LOCAL_DEV_ONLY=true."
        : "N8N_PUBLIC_URL must be the CRM's https origin, such as https://hdmarketing.tech (no path).",
    );
  return { enabled: true, publicUrl, resource: publicUrl + "/api/n8n/mcp" };
}
