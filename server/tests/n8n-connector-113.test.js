import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import request from "supertest";
import { createHash, randomBytes } from "node:crypto";
import { createApp } from "../src/app.js";
import { n8nConfig, n8nLocalProblems } from "../src/n8n/config.js";
import { AREAS, N8N_TOOLS, areaOf } from "../src/n8n/areas.js";
import { TOOLS } from "../src/mcp/tools.js";
import { mcpConfig } from "../src/mcp/config.js";
import { localOnlyProblems } from "../src/config/runtime.js";
import { presentAuditEntry } from "../src/services/auditHistory.js";
import { trustedMfaFixture } from "./trusted-mfa-fixture.js";
import { resetPeople, startCrmDatabase } from "./crm-fixture.js";
// Update 113: the n8n connector. A read-only MCP server at /api/n8n/mcp for
// n8n, separate from the Claude connector: its own access keys (shown once,
// stored as SHA-256), its own switches (n8n on or off and the areas it may
// read, all off at first; payroll needs the Accounts PIN), its own rate
// limits and activity log. All data here is synthetic.
vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const admin = "11300000-0000-4000-8000-000000000001",
  ali = "11300000-0000-4000-8000-000000000002",
  sara = "11300000-0000-4000-8000-000000000003",
  admin2 = "11300000-0000-4000-8000-000000000004";
const PUBLIC = "http://localhost:3001";
let pg, db, one, all;
beforeAll(async () => {
  ({ pg, db, one, all } = await startCrmDatabase());
}, 90000);
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await pg.exec(
    "truncate crm_private.n8n_keys,crm_private.n8n_activity,public.account_unlocks,public.account_security cascade;update crm_private.n8n_settings set enabled=false,areas='{}',payroll_employees=false,version=1 where id;",
  );
  await resetPeople(pg, [admin, ali, sara]);
  await pg.query(
    "insert into auth.users(id,email,email_confirmed_at) values($1,'second@gmail.com',now())",
    [admin2],
  );
  await pg.query(
    "update profiles set active=true,role='admin',name='Second Admin' where id=$1",
    [admin2],
  );
});
const config = (env = {}) =>
  n8nConfig({
    N8N_ENABLED: "true",
    N8N_PUBLIC_URL: PUBLIC,
    LOCAL_DEV_ONLY: "true",
    ...env,
  });
const serve = (options = {}) =>
  createApp(options.db ?? trustedMfaFixture(db), {
    n8n: config(options.env),
    ...options,
  });
const as = (user) => ({ Authorization: "Bearer " + user });
const sha = (v) => createHash("sha256").update(v).digest("hex");

let rpcId = 0;
// A JSON-RPC answer arrives as JSON or as a short SSE stream.
const mcp = (server, key, method, params, headers = {}) =>
  request(server)
    .post("/api/n8n/mcp")
    .set({
      ...(key ? { Authorization: "Bearer " + key } : {}),
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2025-06-18",
      ...headers,
    })
    .buffer(true)
    .parse((res, done) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => {
        res.text = text;
        let body = {};
        try {
          body = JSON.parse(text);
        } catch {
          const data = text
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim());
          body = data.length ? JSON.parse(data.at(-1)) : {};
        }
        done(null, body);
      });
    })
    .send({ jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) });
const call = async (server, key, name, args = {}) => {
  const response = await mcp(server, key, "tools/call", {
    name,
    arguments: args,
  });
  expect(response.status).toBe(200);
  const result = response.body.result;
  const text = result?.content?.[0]?.text ?? "";
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // A message, not a report.
  }
  return { result, text, json, error: response.body.error };
};
const createKey = async (server, body = {}) => {
  const response = await request(server)
    .post("/api/admin/n8n/keys")
    .set(as(admin))
    .send({ label: "n8n server", days: 90, ...body });
  expect(response.status).toBe(201);
  return response.body;
};
const settings = async (server, body, headers = {}) => {
  const current = await request(server).get("/api/admin/n8n").set(as(admin));
  return request(server)
    .put("/api/admin/n8n/settings")
    .set({ ...as(admin), ...headers })
    .send({
      enabled: true,
      areas: [],
      payroll_employees: false,
      version: current.body.version,
      ...body,
    });
};
// The Accounts PIN unlock, as the Accounts page leaves it.
const unlock = async (user = admin) => {
  const token = randomBytes(32).toString("hex");
  const version = (
    await one(
      "insert into public.account_security(admin_id,pin_hash) values($1,$2) on conflict(admin_id) do update set pin_hash=excluded.pin_hash returning version",
      [user, "scrypt1:" + "a".repeat(32) + ":" + "b".repeat(64)],
    )
  ).version;
  await pg.query(
    "insert into public.account_unlocks(token_hash,admin_id,session_hash,pin_version,expires_at) values($1,$2,$3,$4,now()+interval '10 minutes')",
    [sha(token), user, sha("Bearer " + user), version],
  );
  return { "X-Accounts-Unlock": token };
};
const activity = () =>
  all("select * from crm_private.n8n_activity order by id");

describe("n8n connector settings and local safety", () => {
  it("is off unless N8N_ENABLED=true and refuses a non-local address locally", () => {
    expect(n8nConfig({})).toEqual({ enabled: false });
    expect(config().resource).toBe(PUBLIC + "/api/n8n/mcp");
    expect(() =>
      n8nConfig({
        N8N_ENABLED: "true",
        N8N_PUBLIC_URL: "https://hdmarketing.tech",
        LOCAL_DEV_ONLY: "true",
      }),
    ).toThrow(/local address/);
    expect(() =>
      n8nConfig({ N8N_ENABLED: "true", N8N_PUBLIC_URL: "http://crm.example.com" }),
    ).toThrow(/https origin/);
    expect(
      n8nConfig({ N8N_ENABLED: "true", N8N_PUBLIC_URL: "https://hdmarketing.tech" })
        .resource,
    ).toBe("https://hdmarketing.tech/api/n8n/mcp");
    expect(
      n8nLocalProblems({ N8N_ENABLED: "true", N8N_PUBLIC_URL: "https://x.tech" }),
    ).toHaveLength(1);
    expect(
      localOnlyProblems({
        LOCAL_DEV_ONLY: "true",
        SUPABASE_URL: "http://127.0.0.1:54321",
        N8N_ENABLED: "true",
        N8N_PUBLIC_URL: "https://hdmarketing.tech",
      }),
    ).toContain("N8N_PUBLIC_URL must be a local address (http://localhost:3001)");
  });

  it("offers every report in exactly one area, and only the CRM's own read-only reports", () => {
    const listed = AREAS.flatMap((a) => a.tools);
    expect(new Set(listed).size).toBe(listed.length);
    for (const name of listed)
      expect(TOOLS.some((t) => t.name === name)).toBe(true);
    // A report added for Claude needs its own decision before n8n sees it.
    for (const t of TOOLS) expect(areaOf(t.name)).not.toBeNull();
    expect(N8N_TOOLS).toHaveLength(TOOLS.length);
    expect(AREAS.map((a) => a.key)).toEqual([
      "business",
      "agents",
      "teams",
      "leads",
      "kpis",
      "attendance",
      "automation",
      "payroll",
    ]);
  });

  it("starts with n8n off and nothing allowed; administrators only", async () => {
    const server = serve();
    const page = await request(server).get("/api/admin/n8n").set(as(admin));
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({
      server_enabled: true,
      server_url: PUBLIC + "/api/n8n/mcp",
      enabled: false,
      areas: [],
      payroll_employees: false,
      keys: [],
    });
    expect(page.body.catalog).toHaveLength(8);
    expect((await request(server).get("/api/admin/n8n").set(as(ali))).status).toBe(403);
    expect(
      (await request(server).put("/api/admin/n8n/settings").set(as(ali)).send({})).status,
    ).toBe(403);
    expect(
      (await request(serve({ n8n: { enabled: false } })).get("/api/admin/n8n").set(as(admin)))
        .body,
    ).toMatchObject({ server_enabled: false, server_url: null });
  });
});

describe("n8n access keys", () => {
  it("shows a key once, stores only its hash and records it in Audit history", async () => {
    const server = serve();
    const made = await createKey(server);
    expect(made.key).toMatch(/^hdk_n8n_[A-Za-z0-9_-]{43}$/);
    const row = await one("select * from crm_private.n8n_keys");
    expect(row.key_hash).toBe(sha(made.key));
    expect(JSON.stringify(row)).not.toContain(made.key);
    expect(row.hint).toBe(made.key.slice(0, 12));
    const page = await request(server).get("/api/admin/n8n").set(as(admin));
    expect(JSON.stringify(page.body)).not.toContain(made.key);
    expect(JSON.stringify(page.body)).not.toContain(row.key_hash);
    expect(page.body.keys[0]).toMatchObject({
      label: "n8n server",
      hint: made.key.slice(0, 12),
      status: "active",
      created_by_name: "Owner",
    });
    const entry = await one(
      "select * from public.audit_log where action='n8n_key_created'",
    );
    expect(entry.actor_id).toBe(admin);
    expect(presentAuditEntry({ ...entry, actor_name: "Owner" }).title).toBe(
      "Created an n8n access key",
    );
  });

  it("refuses requests without a valid key, from browsers, and while n8n is off", async () => {
    const server = serve();
    expect((await mcp(server, null, "tools/list")).status).toBe(401);
    expect((await mcp(server, "not-a-key", "tools/list")).status).toBe(401);
    const unknown = "hdk_n8n_" + randomBytes(32).toString("base64url");
    expect((await mcp(server, unknown, "tools/list")).status).toBe(401);
    const { key } = await createKey(server);
    const browser = await mcp(server, key, "tools/list", undefined, {
      Origin: PUBLIC,
    });
    expect(browser.status).toBe(403);
    const off = await mcp(server, key, "tools/list");
    expect(off.status).toBe(403);
    expect(off.body.error).toMatch(/switched off/);
    expect((await activity()).at(-1)).toMatchObject({
      event: "key_refused",
      outcome: "refused",
      detail: "n8n access is switched off in the CRM",
    });
  });

  it("stops revoked and expired keys, keys from other addresses, and keys of a disabled admin", async () => {
    const server = serve();
    await settings(server, { areas: ["automation"] });
    const a = await createKey(server, { label: "revoked" });
    expect((await mcp(server, a.key, "tools/list")).status).toBe(200);
    expect(
      (await request(server).post(`/api/admin/n8n/keys/${a.id}/revoke`).set(as(admin))).status,
    ).toBe(200);
    const revoked = await mcp(server, a.key, "tools/list");
    expect(revoked.status).toBe(401);
    expect(revoked.body.error).toMatch(/revoked/);

    const b = await createKey(server, { label: "expired" });
    await pg.query(
      "update crm_private.n8n_keys set expires_at=now()-interval '1 minute' where id=$1",
      [b.id],
    );
    expect((await mcp(server, b.key, "tools/list")).body.error).toMatch(/expired/);

    const c = await createKey(server, {
      label: "office only",
      allowed_ips: ["203.0.113.7"],
    });
    expect((await mcp(server, c.key, "tools/list")).body.error).toMatch(
      /Address not allowed/,
    );
    const d = await createKey(server, {
      label: "local",
      allowed_ips: ["127.0.0.1", "::1"],
    });
    expect((await mcp(server, d.key, "tools/list")).status).toBe(200);

    // The administrator who created the keys is disabled: they stop at once.
    await pg.query("update profiles set active=false where id=$1", [admin]);
    expect((await mcp(server, d.key, "tools/list")).status).toBe(401);
    expect(
      (await one("select revoked_reason from crm_private.n8n_keys where id=$1", [d.id]))
        .revoked_reason,
    ).toMatch(/Account disabled/);
    const refused = (await activity()).filter((r) => r.event === "key_refused");
    expect(refused.map((r) => r.detail)).toEqual(
      expect.arrayContaining([
        "Key revoked",
        "Key expired",
        "Address not allowed for this key",
      ]),
    );
  });

  it("rotates a key: the new one works and the old one stops within 24 hours", async () => {
    const server = serve();
    await settings(server, { areas: ["automation"] });
    const old = await createKey(server, { days: 30 });
    const rotated = await request(server)
      .post(`/api/admin/n8n/keys/${old.id}/rotate`)
      .set(as(admin));
    expect(rotated.status).toBe(201);
    expect(rotated.body.key).not.toBe(old.key);
    expect((await mcp(server, rotated.body.key, "tools/list")).status).toBe(200);
    expect((await mcp(server, old.key, "tools/list")).status).toBe(200);
    const left = await one(
      "select extract(epoch from expires_at-now()) s from crm_private.n8n_keys where id=$1",
      [old.id],
    );
    expect(Number(left.s)).toBeLessThanOrEqual(24 * 3600);
    expect(Number(left.s)).toBeGreaterThan(23 * 3600);
  });

  it("allows at most 3 active keys and checks the input", async () => {
    const server = serve();
    for (const label of ["one", "two", "three"]) await createKey(server, { label });
    const fourth = await request(server)
      .post("/api/admin/n8n/keys")
      .set(as(admin))
      .send({ label: "four", days: 90 });
    expect(fourth.status).toBe(400);
    expect(fourth.body.error).toMatch(/3 active keys/);
    const bad = await request(server)
      .post("/api/admin/n8n/keys")
      .set(as(admin))
      .send({ label: "x", days: 365 });
    expect(bad.status).toBe(400);
    const extra = await request(server)
      .post("/api/admin/n8n/keys")
      .set(as(admin))
      .send({ label: "x", days: 30, scope: "all" });
    expect(extra.status).toBe(400);
  });
});

describe("n8n reports", () => {
  it("offers only the areas switched on, refuses the others, and logs every report", async () => {
    const server = serve();
    const { key } = await createKey(server);
    await settings(server, { areas: ["agents"] });
    const list = await mcp(server, key, "tools/list");
    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((t) => t.name).sort()).toEqual(
      [
        "compare_agents",
        "get_agent_performance",
        "get_agents_summary",
        "get_calls_summary",
      ].sort(),
    );
    for (const t of list.body.result.tools)
      expect(t.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    const ok = await call(server, key, "get_agents_summary", {
      period: "yesterday",
    });
    expect(ok.result.isError).toBeFalsy();
    expect(ok.json.report).toBeTruthy();
    expect(ok.json.period.time_zone ?? ok.json.period.timezone).toBeTruthy();
    const refused = await call(server, key, "get_kpi_status", {
      period: "yesterday",
    });
    expect(refused.result.isError).toBe(true);
    expect(refused.text).toMatch(/KPIs is switched off for n8n/);
    const log = await activity();
    expect(log.at(-2)).toMatchObject({
      event: "tool_call",
      area: "agents",
      tool: "get_agents_summary",
      outcome: "ok",
      user_id: admin,
      args: { period: "yesterday" },
    });
    expect(log.at(-1)).toMatchObject({
      event: "tool_call",
      area: "kpis",
      tool: "get_kpi_status",
      outcome: "refused",
      detail: "Area switched off",
    });
    // A change takes effect on the next request.
    await settings(server, { areas: ["kpis"] });
    expect(
      (await call(server, key, "get_agents_summary", { period: "yesterday" })).text,
    ).toMatch(/Agent performance is switched off/);
    expect(
      (await call(server, key, "get_kpi_status", { period: "yesterday" })).result
        .isError,
    ).toBeFalsy();
  });

  it("refuses unknown and malformed arguments, as for Claude", async () => {
    const server = serve();
    const { key } = await createKey(server);
    await settings(server, { areas: ["agents"] });
    const extra = await call(server, key, "get_agents_summary", {
      period: "yesterday",
      sql: "select 1",
    });
    expect(extra.result?.isError || extra.error).toBeTruthy();
    const bad = await call(server, key, "get_agent_performance", {
      agent: "Robert'); drop table leads;--",
      period: "yesterday",
    });
    expect(bad.result?.isError || bad.error).toBeTruthy();
    const batch = await request(server)
      .post("/api/n8n/mcp")
      .set({
        Authorization: "Bearer " + key,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      })
      .send([
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ]);
    expect(batch.status).toBe(400);
  });

  it("needs the Accounts PIN to allow payroll, records each payroll read and tells admins", async () => {
    const server = serve();
    const { key } = await createKey(server);
    const locked = await settings(server, { areas: ["payroll"] });
    expect(locked.status).toBe(423);
    expect(locked.body.code).toBe("ACCOUNTS_UNLOCK_REQUIRED");
    const allowed = await settings(server, { areas: ["payroll"] }, await unlock());
    expect(allowed.status).toBe(200);
    expect(allowed.body.areas).toEqual(["payroll"]);
    // Already allowed: saving again needs no PIN.
    expect((await settings(server, { areas: ["payroll", "kpis"] })).status).toBe(200);
    const noticed = await all(
      "select user_id,title from public.notifications where type='n8n_payroll' order by user_id",
    );
    expect(noticed.map((n) => n.user_id).sort()).toEqual([admin, admin2].sort());

    const totals = await call(server, key, "get_authorized_payroll_summary", {
      month: "2026-11",
    });
    expect(totals.result.isError).toBeFalsy();
    expect(totals.json.data.employees).toBeUndefined();
    const audit = await all(
      "select * from crm_private.payroll_audit where action='n8n_payroll_read'",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: admin, reference: key.slice(0, 12) });
    expect(
      (await all("select title from public.notifications where type='n8n_payroll' and title='n8n read payroll today'"))
        .length,
    ).toBe(2);

    // Each employee's figures need their own switch (and the PIN again).
    const each = await call(server, key, "get_authorized_payroll_summary", {
      month: "2026-11",
      include_employees: true,
    });
    expect(each.result.isError).toBe(true);
    expect(each.text).toMatch(/not allowed for n8n/);
    expect(
      (await settings(server, { areas: ["payroll"], payroll_employees: true })).status,
    ).toBe(423);
    expect(
      (
        await settings(
          server,
          { areas: ["payroll"], payroll_employees: true },
          await unlock(),
        )
      ).status,
    ).toBe(200);
    const withEmployees = await call(server, key, "get_authorized_payroll_summary", {
      month: "2026-11",
      include_employees: true,
    });
    expect(withEmployees.result.isError).toBeFalsy();
    expect(Array.isArray(withEmployees.json.data.employees)).toBe(true);
    expect(
      (await all("select 1 from crm_private.payroll_audit where action='n8n_payroll_read'"))
        .length,
    ).toBe(2);
  });

  it("does not answer when the activity log cannot be written", async () => {
    const base = trustedMfaFixture(db);
    const failing = {
      ...base,
      rpc: (name, args) =>
        name === "n8n_activity_add"
          ? Promise.resolve({ data: null, error: { code: "XX000" } })
          : base.rpc(name, args),
    };
    const server = serve();
    const { key } = await createKey(server);
    await settings(server, { areas: ["automation"] });
    const broken = serve({ db: failing });
    const answer = await call(broken, key, "get_auto_shuffle_status", {});
    expect(answer.result.isError).toBe(true);
    expect(answer.text).toMatch(/could not record this request/);
  });

  it("limits each key's requests", async () => {
    const server = serve({ rateLimits: { n8nCalls: 2 } });
    const { key } = await createKey(server);
    await settings(server, { areas: ["automation"] });
    expect((await mcp(server, key, "tools/list")).status).toBe(200);
    expect((await mcp(server, key, "tools/list")).status).toBe(200);
    expect((await mcp(server, key, "tools/list")).status).toBe(429);
  });

  it("keeps the n8n and Claude connectors apart", async () => {
    const server = serve({
      mcp: mcpConfig({
        MCP_ENABLED: "true",
        MCP_PUBLIC_URL: "http://localhost:5173",
        LOCAL_DEV_ONLY: "true",
      }),
    });
    const { key } = await createKey(server);
    await settings(server, { areas: ["automation"] });
    // An n8n key is not a Claude token, and a CRM sign-in is not an n8n key.
    const claude = await request(server)
      .post("/api/mcp")
      .set({
        Authorization: "Bearer " + key,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      })
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(claude.status).toBe(401);
    expect((await mcp(server, admin, "tools/list")).status).toBe(401);
    // n8n's activity is its own; Claude's log is untouched.
    expect((await all("select 1 from crm_private.mcp_activity")).length).toBe(0);
  });
});
