// Storage for the connector's OAuth authorization server (oidc-provider's
// adapter interface), in PostgreSQL through update 106's functions. Rows are
// keyed by the SHA-256 of each value; bearer values (codes, access and
// refresh tokens) are also left out of the stored payload and put back from
// the value presented, so a database reader cannot use them.
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";

export const sha256 = (value) =>
  createHash("sha256").update(String(value), "utf8").digest("hex");
const BEARER = new Set([
  "AccessToken",
  "RefreshToken",
  "AuthorizationCode",
  "RegistrationAccessToken",
  "PushedAuthorizationRequest",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function call(db, name, args) {
  const { data, error } = await db.rpc(name, args);
  if (error)
    throw Object.assign(
      new Error(
        ["PGRST202", "42883"].includes(error.code)
          ? "The Claude connector needs CRM database update 106 after 105."
          : "Claude connector storage failed",
      ),
      { status: 503 },
    );
  return data;
}

export function oauthAdapter(db) {
  return class ClaudeConnectorStore {
    constructor(model) {
      this.model = model;
    }
    async upsert(id, payload, expiresIn) {
      const stored = { ...payload };
      if (BEARER.has(this.model)) delete stored.jti;
      const grant = this.model === "Grant" ? id : (payload.grantId ?? null);
      await call(db, "mcp_oauth_upsert", {
        p_model: this.model,
        p_id_hash: sha256(id),
        p_payload: stored,
        p_grant_id: grant === null ? null : String(grant),
        p_uid_hash:
          this.model === "Session" && payload.uid ? sha256(payload.uid) : null,
        p_account: UUID.test(payload.accountId ?? "")
          ? payload.accountId
          : null,
        p_expires_in: Number.isFinite(expiresIn) ? Math.ceil(expiresIn) : null,
      });
    }
    async find(id) {
      const payload = await call(db, "mcp_oauth_find", {
        p_model: this.model,
        p_id_hash: sha256(id),
      });
      if (!payload) return undefined;
      return BEARER.has(this.model) ? { ...payload, jti: id } : payload;
    }
    async findByUid(uid) {
      const payload = await call(db, "mcp_oauth_find_uid", {
        p_model: this.model,
        p_uid_hash: sha256(uid),
      });
      return payload ?? undefined;
    }
    async findByUserCode() {
      return undefined;
    }
    async consume(id) {
      await call(db, "mcp_oauth_consume", {
        p_model: this.model,
        p_id_hash: sha256(id),
      });
    }
    async destroy(id) {
      await call(db, "mcp_oauth_destroy", {
        p_model: this.model,
        p_id_hash: sha256(id),
      });
    }
    async revokeByGrantId(grantId) {
      await call(db, "mcp_oauth_revoke_grant", { p_grant_id: String(grantId) });
    }
  };
}

// Cookie-signing keys and the token service's signing key, made once per
// database and shared by every API process. Never logged or returned.
export async function connectorKeys(db) {
  const cookieKeys = await call(db, "mcp_secret", {
    p_name: "cookie_keys",
    p_value: [randomBytes(32).toString("base64url")],
  });
  const fresh = () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = privateKey.export({ format: "jwk" });
    return {
      keys: [
        {
          ...jwk,
          alg: "ES256",
          use: "sig",
          kid: createHash("sha256")
            .update(jwk.x + jwk.y)
            .digest("base64url")
            .slice(0, 16),
        },
      ],
    };
  };
  const jwks = await call(db, "mcp_secret", {
    p_name: "jwks",
    p_value: fresh(),
  });
  if (!Array.isArray(cookieKeys) || !cookieKeys.length || !jwks?.keys?.length)
    throw new Error("Claude connector keys are unreadable");
  return { cookieKeys, jwks };
}
