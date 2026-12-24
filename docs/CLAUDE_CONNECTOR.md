# Claude connector (update 106)

Administrators can connect Claude.ai to the CRM and ask about the business in English or Roman Urdu. Claude reads CRM reports as the person who connected it, through read-only tools. It cannot change anything, and customer names, phone numbers, emails and notes are never sent to it.

The connector is **off** unless `MCP_ENABLED=true`. Switching it on in production is a release step that needs the owner's approval (see [Release and rollback](#release-and-rollback)).

## How it fits in the CRM

```
Claude.ai ──HTTPS──> Nginx /api/ ──> CRM API (Express, PM2)
                                     ├─ /api/mcp                 MCP server (Streamable HTTP, stateless)
                                     ├─ /api/mcp/oauth/*         OAuth 2.1 authorization server (oidc-provider)
                                     └─ /api/admin/claude/*      Administration → Claude connector
Person's browser ──> /connect/claude (CRM page) ──> approves, signed in as usual
```

- The connector runs inside the existing API process and uses the existing database, Nginx `/api/` proxy and deploy procedure. No new service, port or worker.
- **MCP server:** `@modelcontextprotocol/server` 2.5.0 with `createMcpHandler`. Each request gets a fresh, stateless server whose tools act as the token's person. Protocol versions 2025-03-26 to 2025-11-25 are answered as short SSE streams; 2026-07-28 clients get the per-request mode.
- **Authorization server:** `oidc-provider` 9.16.1 (OpenID Certified), configured for OAuth 2.1 only. The CRM did not have an OAuth server role, so a standards-compliant implementation is used rather than a custom token handshake. Its storage is the CRM database (update 106), through security-definer functions only the API's service role can call.
- **Approval:** `/authorize` sends the browser to the CRM's own `/connect/claude` page. The person signs in to the CRM as they always do and approves or denies there. A CRM session alone is never accepted as a Claude token, and a Claude token never works on the CRM's other APIs.

### Addresses

With `MCP_PUBLIC_URL=https://hdmarketing.tech`:

| Address                                                 | What                                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------- |
| `https://hdmarketing.tech/api/mcp`                      | MCP server URL. This is the address added in Claude.                       |
| `/api/mcp/.well-known/oauth-protected-resource`         | Protected Resource Metadata (RFC 9728), named in every 401 challenge.      |
| `/api/mcp/oauth`                                        | Issuer. It has `/authorize`, `/token`, `/register`, `/revoke` and `/jwks`. |
| `/api/mcp/oauth/.well-known/openid-configuration`       | Authorization server metadata, under the existing `/api/` proxy.           |
| `/.well-known/oauth-protected-resource/api/mcp`         | RFC 9728 address. Needs Nginx to forward it (optional, see blockers).      |
| `/.well-known/oauth-authorization-server/api/mcp/oauth` | RFC 8414 address. Needs Nginx to forward it (optional).                    |
| `/.well-known/openid-configuration/api/mcp/oauth`       | OpenID path-inserted address. Needs Nginx to forward it (optional).        |
| `/connect/claude`                                       | CRM approval page (single-page app route).                                 |
| `/claude-connector`                                     | Administration → Claude connector page.                                    |

Every address comes from `MCP_PUBLIC_URL`. The `Host` and `X-Forwarded-*` headers a client sends are ignored.

## Security model

| Requirement                         | How it is met                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OAuth that Claude.ai supports       | Authorization code with PKCE S256 (required), public or secret-holding clients, Dynamic Client Registration, refresh tokens, RFC 9207 `iss`, RFC 8707 resource indicators, RFC 7009 revocation, 401 with `resource_metadata`.                                                                                                                                                                                                                                                                                                              |
| Who may register                    | Registration accepts only Claude's callbacks (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`), public clients or clients with a secret the CRM issues (`client_secret_post`, `client_secret_basic`; PKCE is still required), and only the code and refresh grants. Scopes a client names at registration are ignored. A refused registration logs one `mcp_registration_refused` line in the API log. Loopback callbacks are allowed only when `MCP_ALLOW_LOOPBACK_REDIRECTS=true` (local testing). |
| Who may connect                     | Active administrators only (version 1). Agents, team leads and staff are refused on the approval page, and again at the token and on every request.                                                                                                                                                                                                                                                                                                                                                                                        |
| Consent                             | An explicit Approve on the CRM page, signed in. The interaction cookie ties the approval to the browser that started it. Earlier approvals are never reused. Salary & payroll is a separate scope, off unless ticked.                                                                                                                                                                                                                                                                                                                      |
| Short-lived tokens                  | Opaque access tokens, 60 minutes by default (5 to 60). A connection lasts 30 days by default (1 to 90); refreshes never extend it.                                                                                                                                                                                                                                                                                                                                                                                                         |
| Token binding                       | Every access token is issued for exactly `MCP_PUBLIC_URL/api/mcp` (audience checked on every request). No token passthrough: tools call the database, never another service with the token.                                                                                                                                                                                                                                                                                                                                                |
| Refresh rotation and reuse          | Each refresh replaces the refresh token. Replaying an old one ends the whole connection (`invalid_grant`).                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Revocation                          | Disconnect in Administration → Claude connector, RFC 7009 `/revoke`, or account changes. Disabling, deleting or re-roling an account deletes its connections at once (database trigger); each request also re-checks the account.                                                                                                                                                                                                                                                                                                          |
| Stored secrets                      | Codes and tokens are stored only as SHA-256 hashes, without their values. A client secret is kept in the client's record (it must be compared), in `crm_private`, which only the API's service role can read. Signing and cookie keys are generated per database and never logged or returned.                                                                                                                                                                                                                                             |
| Server-side authorization           | Every tool runs the CRM's own report functions with `p_actor` = the connected person. The database enforces administrator access again (42501).                                                                                                                                                                                                                                                                                                                                                                                            |
| No arbitrary SQL, no new data layer | 16 fixed tools with strict schemas: unknown keys are refused, values are typed and bounded, and names must match a pattern. They call only vetted CRM report functions through the existing service connection.                                                                                                                                                                                                                                                                                                                            |
| Bounded queries                     | Periods are capped per tool (31 to 366 days), lists hold 1 to 50 rows, and a result is at most 100,000 characters. Request bodies are capped at 256 KB.                                                                                                                                                                                                                                                                                                                                                                                    |
| Privacy                             | Only aggregates, agent names and UIDs, and lead numbers (HD-000123). Never customer names, phones, emails, CNICs, notes, messages or recordings. Payroll needs its own scope.                                                                                                                                                                                                                                                                                                                                                              |
| Prompt injection                    | Text from the CRM (agent, team, property and ad names) has control, invisible and bidirectional characters removed and is shortened. Every report says text values are data, not instructions, and the server instructions repeat it. Notes are never returned.                                                                                                                                                                                                                                                                            |
| Rate limits                         | `mcpOAuth` 100 per 15 min per address; `mcpRegister` 20 per hour per address; `mcpCalls` 60 per minute per person; unauthenticated MCP requests count against `unauthenticated`. See [RATE_LIMITS.md](RATE_LIMITS.md).                                                                                                                                                                                                                                                                                                                     |
| Audit                               | Connect and Disconnect appear in Audit history (Sign-in and security). Every tool call, refusal and token refusal is in the connector's activity log with person, tool, arguments, result, rows and duration. A tool is not answered if its log entry cannot be written. Kept 180 days.                                                                                                                                                                                                                                                    |
| Browser attacks                     | Only the CRM's own `Origin` (or none) may call `/api/mcp`. The approval page follows only the CRM's own `/api/mcp/oauth/authorize/…` address. The sign-in return path accepts only `/connect/claude?…`, for 15 minutes.                                                                                                                                                                                                                                                                                                                    |
| Local safety                        | With `LOCAL_DEV_ONLY=true`, `MCP_PUBLIC_URL` must be a local address, so a local CRM can never present itself as production.                                                                                                                                                                                                                                                                                                                                                                                                               |

### Scopes

| Scope          | Gives                                                                                                | Default                                 |
| -------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `crm.read`     | Every report tool except payroll.                                                                    | Always granted.                         |
| `payroll.read` | `get_authorized_payroll_summary` (Salary & payroll totals; each employee's figures only when asked). | Off unless ticked on the approval page. |

Claude may also ask for `offline_access` (refresh tokens). Scope values the CRM doesn't know (such as a client's own names) are left out, and a request with no CRM scope gets `crm.read` (RFC 6749 §3.3).

## Tools

All tools are read-only (`readOnlyHint: true`, `destructiveHint: false`, `openWorldHint: false`). Periods are named (`today`, `yesterday`, `this_week`, `last_week`, `last_7_days`, `this_month`, `last_month`, `last_30_days`, `last_90_days`, `this_year`) or given as `from` and `to` dates (YYYY-MM-DD, both inclusive) in Pakistan time.

| Tool                             | Answers                                                                                                                                  | CRM functions                                                                    |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `get_business_overview`          | Company summary for a period: leads, calls, first calls and speed, follow-ups, visits, won deals, revenue, sources, open leads by stage. | `crm_metrics`                                                                    |
| `get_agents_summary`             | Every agent's Team performance numbers plus "now" counts and a total.                                                                    | `report_team`, `report_agents`, `team_overview`                                  |
| `get_agent_performance`          | One agent (name or UID): numbers, day by day (up to 92 days) and current pipeline.                                                       | as above, `report_team_days`, `admin_agent_pipeline`                             |
| `compare_agents`                 | 2 to 8 agents side by side, with the previous period of the same length and the change.                                                  | `report_team`, `report_agents`                                                   |
| `get_calls_summary`              | Calls, answered, answer rate, leads called and spoken to, first calls on time, outcomes, talk time.                                      | `report_team`, `report_agents`, `report_team_days`                               |
| `get_kpi_status`                 | Daily KPI results (up to 31 days) per agent and KPI, weekly KPIs, missing entries, today's calls.                                        | `kpi_facts` + the Daily KPIs report logic                                        |
| `get_never_worked_leads`         | Assigned but Never Called per agent, the unassigned pool, leads an agent never had; optional list by lead number.                        | `admin_lead_list`                                                                |
| `get_lead_pipeline_summary`      | Open leads by stage, Hot/Warm/Cold and follow-ups per agent, funnel for leads created in the period.                                     | `crm_metrics`, `report_funnel`, `admin_pipeline_agents`                          |
| `get_followups_summary`          | Due and overdue now, created and completed in the period; optional most overdue by lead number.                                          | `crm_metrics`, Team performance, `report_team_drilldown`                         |
| `get_site_visits_summary`        | Visits by status, agent and location (up to 92 days), upcoming now; optional list.                                                       | `visit_calendar`, `crm_metrics`                                                  |
| `get_deals_summary`              | Won deals and revenue, funnel, lost by reason, source and agent, results by source.                                                      | `crm_metrics`, `report_funnel`, `report_lost`, `report_sources`, `report_agents` |
| `get_auto_assignment_status`     | Auto Assign state, rules, waiting leads, receivers, capacity, background job, problems.                                                  | `auto_assign_status`                                                             |
| `get_auto_shuffle_status`        | Auto Shuffle mode, run days and time, limits, receivers, excluded agents, next run, latest runs (planned versus moved).                  | `shuffle_settings_get`, `shuffle_runs_list`                                      |
| `get_team_performance`           | Teams with their combined numbers, agents in no team, the company pool.                                                                  | `team_overview` + Team performance                                               |
| `get_attendance_summary`         | Today's snapshot and, for up to 62 days, each employee's attendance.                                                                     | `attendance_overview`, `attendance_period`                                       |
| `get_attendance_times`           | Check-in and check-out times (PKT): one employee's days for up to 62 days with totals and average times, or everyone for up to 7 days.   | `attendance_employees`, `attendance_employee`, `attendance_daily`                |
| `get_authorized_payroll_summary` | One month's payroll status and totals; each employee only when asked. Needs `payroll.read`.                                              | `payroll_overview`                                                               |

### How every answer is shaped

Every report has the same shape:

- `period`: dates, length, label and time zone (Asia/Karachi, PKT, UTC+5), with a note while it includes today.
- `generated_at` and `data_freshness`: live, no cache.
- `definitions`: the CRM's own wording for each number (Reports, Team performance and the dashboard).
- `notes`, and `records_returned` for lists.

The server instructions tell Claude to:

- answer in the user's language;
- state the period, the time zone and what each number counts;
- keep "in the period" apart from "now";
- keep first calls apart from answered calls, and planned shuffles apart from moved ones;
- never invent missing numbers;
- use tables for comparisons, then a short summary and management actions.

## Settings

| Setting                        | Default                | Notes                                                                                                                             |
| ------------------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_ENABLED`                  | `false`                | Only `true` mounts the connector.                                                                                                 |
| `MCP_PUBLIC_URL`               | none                   | The CRM's origin, without a path: `https://hdmarketing.tech`. Locally, the address you open the CRM at (`http://localhost:5173`). |
| `MCP_ACCESS_TOKEN_MINUTES`     | 60                     | 5 to 60.                                                                                                                          |
| `MCP_CONNECTION_DAYS`          | 30                     | 1 to 90. After this many days, Claude asks to connect again.                                                                      |
| `MCP_REDIRECT_URIS`            | Claude's two callbacks | Comma-separated https callbacks.                                                                                                  |
| `MCP_ALLOW_LOOPBACK_REDIRECTS` | `false`                | Local testing with Claude Code or the MCP Inspector only.                                                                         |
| `RATE_LIMIT_MCP_*`             | 100 / 20 / 60          | See [RATE_LIMITS.md](RATE_LIMITS.md).                                                                                             |

The startup check refuses an unusable setting. With `LOCAL_DEV_ONLY=true` it also refuses a non-local `MCP_PUBLIC_URL`.

## Local testing

1. Back up the local database (`pg_dump`), then apply `supabase/migrations/106_claude_connector.sql` to **local** Supabase only.
2. In the root `.env`, set `MCP_ENABLED=true` and `MCP_PUBLIC_URL=http://localhost:5173` (keep `LOCAL_DEV_ONLY=true`). Start the app with `npm run dev`.
3. Test with the MCP Inspector (`npx @modelcontextprotocol/inspector`, needs `MCP_ALLOW_LOOPBACK_REDIRECTS=true`) or with `server/tests/claude-connector-106.test.js`. Claude.ai itself cannot reach a local address.

Focused tests: `npm test -w server -- claude-connector-106` (41 tests, in-memory database, synthetic data) and `npm test -w client -- claude-connector` (14 tests).

## Claude.ai setup (after an approved release)

1. In Claude, open **Settings → Connectors → Add custom connector**. On Team or Enterprise plans, an owner adds it under organization settings.
2. Name it **HD Marketing CRM**. Set the URL to `https://hdmarketing.tech/api/mcp` and leave the advanced OAuth fields empty (Claude registers itself).
3. Choose **Connect**. The CRM opens: sign in as the administrator if asked, check the request and choose **Approve**. Tick Salary & payroll only if Claude should see payroll.
4. In a chat, enable the connector from the tools menu and ask a question.
5. The connection appears in **Administration → Claude connector**, which has **Disconnect**.

### Read-only test questions

| English                                                                     | Roman Urdu                                                                       |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| How is the business this month so far compared with last month?             | Is mahine ab tak business kaisa hai, pichle mahine ke muqable mein?              |
| Which agents made the most calls this week, and what was their answer rate? | Is hafte sab se zyada calls kis agent ne ki, aur answer rate kya raha?           |
| Compare the two agents with the most leads over the last 7 days in a table. | Pichle 7 din mein sab se zyada leads wale do agents ka table mein muqabla karo.  |
| How many assigned leads has nobody called yet, per agent?                   | Har agent ke kitne assigned leads abhi tak kisi ne call nahi kiye?               |
| Which follow-ups are most overdue right now?                                | Abhi sab se purane overdue follow-ups kaun se hain?                              |
| Did agents meet their Daily KPIs yesterday? Explain any misses.             | Kal agents ne Daily KPIs poore kiye? Jo miss hue unki wajah batao.               |
| Is Auto Assign on, and how many leads are waiting?                          | Auto Assign on hai? Kitne leads wait kar rahe hain?                              |
| What did the last Auto Shuffle runs plan versus actually move?              | Pichle Auto Shuffle runs mein kitne leads plan hue aur kitne asal mein move hue? |
| Site visits this month by agent and location.                               | Is mahine site visits agent aur location ke hisaab se.                           |
| Suggest three management actions from this week's numbers.                  | Is hafte ke numbers dekh kar teen management actions batao.                      |

Expected refusals:

- Anything that writes, for example "assign these leads". There is no tool for it.
- A customer's phone number. It is never available.
- Payroll without the payroll tick.

## Release and rollback

Each step below is a production operation. Each needs the owner's separate, explicit approval, after a fresh verified encrypted backup.

1. **Migration 106:** `supabase/migrations/106_claude_connector.sql`, applied after 105. It is additive: new tables in `crm_private`, new functions, and one trigger on `profiles` (after update of `active`, `role` or `deleted_at`, or delete). It sets `lock_timeout` to 5 s.
2. **Deploy the API** (blue/green, as usual) with the connector still off. Check that `/api/mcp` answers the CRM's own 401 without a `resource_metadata` challenge (the connector is not mounted) and that the CRM works as before.
3. **Switch on.** In `/etc/hd-crm/production/server.env`, set `MCP_ENABLED=true` and `MCP_PUBLIC_URL=https://hdmarketing.tech`, then restart the active API slot. The worker is not involved: do not change `JOBS_ENABLED`.
4. **Smoke test:**
   - an unauthenticated `curl -i https://hdmarketing.tech/api/mcp` returns 401 with `resource_metadata`;
   - `/api/mcp/.well-known/oauth-protected-resource` and `/api/mcp/oauth/.well-known/openid-configuration` return JSON with `https://hdmarketing.tech` addresses;
   - the owner connects Claude.ai and asks two read-only questions;
   - the activity shows in Administration → Claude connector.
5. **Optional Nginx change** (owner sudo, `switch.py` template): forward `/.well-known/oauth-protected-resource/`, `/.well-known/oauth-authorization-server/` and `/.well-known/openid-configuration/` to the API, so strict RFC 8414 clients find the metadata at the root as well.

Rollback, fastest first:

- Disconnect connections in Administration → Claude connector.
- Set `MCP_ENABLED=false` and restart the API slot. Every connector address stops at once; stored connections stay unusable.
- Switch back to the previous blue/green slot.

Migration 106 can stay in place: nothing else uses it.

## Monitoring

- **Administration → Claude connector:** connections, last use, reports in the last 7 days, and recent activity with refusals.
- **API log** (PM2): `mcp_tool_error` lines (tool, request ID, error code) and `mcp_protocol_error` lines. `rate_limited` lines name the `mcpOAuth`, `mcpRegister` or `mcpCalls` policy.
- **Audit history → Sign-in and security:** "Connected Claude" and "Disconnected Claude".
- **Database:** `crm_private.mcp_activity` holds 180 days. Expired OAuth rows are removed as new ones are written.
