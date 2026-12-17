// The connector's OAuth 2.1 authorization server: oidc-provider (an
// OpenID Certified implementation) with the CRM's own sign-in for consent.
// Authorization code with PKCE (S256) only, public clients only, refresh
// tokens rotated on every use, resource indicators (RFC 8707) binding each
// access token to the CRM's MCP address, RFC 9207 iss in every response,
// token revocation (RFC 7009) and dynamic client registration (RFC 7591)
// limited to Claude's callback addresses. No password ever reaches this
// code: people approve on the CRM's /connect/claude page, signed in as
// they always are.
import Provider, { errors } from "oidc-provider";
import { CONNECT_ROLES, SCOPES, redirectAllowed } from "./config.js";
import { connectorKeys, oauthAdapter } from "./oauthStore.js";

const ACCOUNT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export async function connectorAccount(db, id) {
  if (!ACCOUNT.test(String(id ?? ""))) return null;
  const { data, error } = await db.rpc("mcp_account", { p_user: id });
  if (error)
    throw Object.assign(new Error("Account check failed"), { status: 503 });
  return data ?? null;
}
export const mayConnect = (account) =>
  Boolean(account?.active && CONNECT_ROLES.includes(account.role));

// Every registering client: Claude's callback (or, when allowed, a loopback
// one), the authorization code and refresh grants only. A client may be
// public (no secret) or hold a secret the provider issues; PKCE S256 is
// required either way, so a secret alone never yields a token.
export const CLIENT_AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];
function checkClient(config, metadata) {
  const uris = metadata.redirect_uris ?? [];
  if (!uris.length || uris.some((u) => !redirectAllowed(config, u)))
    throw new errors.InvalidRedirectUri(
      "Only Claude's callback address can be registered with this CRM.",
    );
  if (!CLIENT_AUTH_METHODS.includes(metadata.token_endpoint_auth_method))
    throw new errors.InvalidClientMetadata(
      "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic",
    );
  if (
    (metadata.grant_types ?? []).some(
      (g) => !["authorization_code", "refresh_token"].includes(g),
    )
  )
    throw new errors.InvalidClientMetadata(
      "Only authorization_code and refresh_token are allowed",
    );
  if ((metadata.response_types ?? []).some((r) => r !== "code"))
    throw new errors.InvalidClientMetadata(
      "Only the code response type is allowed",
    );
  if (metadata.client_name && String(metadata.client_name).length > 100)
    throw new errors.InvalidClientMetadata("client_name is too long");
}

const page = (title, message) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1><p>${message}</p><p><a href="/">Open the CRM</a></p></main></body></html>`;

export async function createAuthorizationServer(db, config) {
  const { cookieKeys, jwks } = await connectorKeys(db);
  const resources = new Set([config.resource, config.resource + "/"]);
  const provider = new Provider(config.issuer, {
    adapter: oauthAdapter(db),
    clients: [],
    jwks,
    cookies: {
      keys: cookieKeys,
      names: {
        session: "_hd_mcp_session",
        interaction: "_hd_mcp_interaction",
        resume: "_hd_mcp_resume",
      },
    },
    // Claims are never released: there is no OpenID sign-in here.
    claims: { openid: ["sub"] },
    scopes: ["openid", "offline_access"],
    responseTypes: ["code"],
    clientAuthMethods: CLIENT_AUTH_METHODS,
    clientDefaults: {
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      id_token_signed_response_alg: "ES256",
    },
    pkce: { required: () => true },
    allowOmittingSingleRegisteredRedirectUri: false,
    clientBasedCORS: () => false,
    features: {
      devInteractions: { enabled: false },
      dPoP: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      introspection: { enabled: false },
      revocation: { enabled: true },
      registration: {
        enabled: true,
        initialAccessToken: false,
        issueRegistrationAccessToken: false,
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => config.resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, indicator) => {
          if (!resources.has(indicator)) throw new errors.InvalidTarget();
          return {
            scope: Object.keys(SCOPES).join(" "),
            audience: config.resource,
            accessTokenTTL: config.accessTokenSeconds,
            accessTokenFormat: "opaque",
          };
        },
      },
    },
    extraClientMetadata: {
      properties: ["hd_crm_client_policy"],
      validator: (_ctx, key, _value, metadata) => {
        if (key === "hd_crm_client_policy") checkClient(config, metadata);
      },
    },
    routes: {
      authorization: "/authorize",
      token: "/token",
      registration: "/register",
      revocation: "/revoke",
      jwks: "/jwks",
    },
    ttl: {
      AccessToken: config.accessTokenSeconds,
      AuthorizationCode: 60,
      Interaction: 15 * 60,
      Session: 15 * 60,
      Grant: config.connectionDays * 86400,
      IdToken: 300,
      // Rotated refresh tokens keep the first one's end: a connection lasts
      // at most connectionDays, then Claude asks to connect again.
      RefreshToken: (ctx, token) => {
        const rotated = ctx?.oidc?.entities?.RotatedRefreshToken;
        if (rotated) {
          token.exp = rotated.exp;
          return rotated.remainingTTL;
        }
        return config.connectionDays * 86400;
      },
    },
    interactions: {
      url: (_ctx, interaction) =>
        `${config.issuerPath}/interaction/${interaction.uid}`,
    },
    // Every connection is approved on the CRM page: an earlier approval is
    // never reused, only the one this interaction just made.
    loadExistingGrant: async (ctx) => {
      const id = ctx.oidc.result?.consent?.grantId;
      return id ? ctx.oidc.provider.Grant.find(id) : undefined;
    },
    issueRefreshToken: async (_ctx, client) =>
      client.grantTypeAllowed("refresh_token"),
    expiresWithSession: async () => false,
    rotateRefreshToken: () => true,
    // Each sign-in and refresh checks the account again: a disabled account
    // or a changed role gets invalid_grant.
    findAccount: async (_ctx, sub) => {
      const account = await connectorAccount(db, sub);
      if (!mayConnect(account)) return undefined;
      return { accountId: sub, claims: async () => ({ sub }) };
    },
    renderError: async (ctx, out) => {
      ctx.type = "html";
      ctx.body = page(
        "Claude connection failed",
        out?.error === "access_denied"
          ? "The connection was not approved."
          : "This connection request could not be completed. Start again from Claude.",
      );
    },
  });
  // Behind Nginx (and the local Vite proxy). The connector sets Host and
  // X-Forwarded-Proto itself from MCP_PUBLIC_URL before any request reaches
  // the provider (see index.js), so nothing a client sends chooses them.
  provider.proxy = true;
  // A refused registration is one structured log line (no secrets): what
  // the client asked for and why it was refused.
  provider.on("registration_create.error", (ctx, error) =>
    process.env.NODE_ENV === "production" &&
    console.log(
      JSON.stringify({
        event: "mcp_registration_refused",
        at: new Date().toISOString(),
        error: error?.error ?? error?.name,
        detail: String(error?.error_description ?? error?.message ?? "").slice(0, 300),
        client_name: String(ctx.oidc?.body?.client_name ?? "").slice(0, 100),
        auth_method: ctx.oidc?.body?.token_endpoint_auth_method ?? null,
        redirect_uris: (Array.isArray(ctx.oidc?.body?.redirect_uris) ? ctx.oidc.body.redirect_uris : [])
          .slice(0, 5)
          .map((u) => String(u).slice(0, 200)),
        grant_types: ctx.oidc?.body?.grant_types ?? null,
        response_types: ctx.oidc?.body?.response_types ?? null,
        keys: Object.keys(ctx.oidc?.body ?? {}).slice(0, 30),
      }),
    ),
  );
  return provider;
}
