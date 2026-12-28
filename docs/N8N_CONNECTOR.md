# n8n connector (update 113)

n8n workflows can read CRM reports in two ways, both read only:
- the **HTTPS API** at `/api/n8n/v1` for the HTTP Request node, with paged record lists (see [N8N_API.md](N8N_API.md), the full API reference);
- the **MCP server** at `/api/n8n/mcp` for the MCP Client and MCP Client Tool nodes.

Administrators control both in **Claude connector → n8n**:

- switch n8n on or off;
- choose which areas it may read (all off at first);
- create, rotate and revoke access keys;
- see every request n8n made.

It is **separate from the Claude connector** (update 106). It has its own address, access keys, switches, rate limits and activity log. The only thing the two share is the CRM's read-only report code: `server/src/mcp/tools.js`, which the n8n connector imports without changing.

The connector is **off** unless `N8N_ENABLED=true`. Switching it on in production is a release step that needs the owner's approval.

## How it fits in the CRM

```
n8n (HTTP Request, MCP Client or MCP Client Tool) ──HTTPS──> Nginx /api/ ──> CRM API (Express, PM2)
                                                                   ├─ /api/n8n/v1/*      HTTPS API (GET only, paged lists)
                                                                   ├─ /api/n8n/mcp       MCP server (Streamable HTTP, stateless)
                                                                   └─ /api/admin/n8n/*   Claude connector → n8n tab
```

There is no new service, port, worker or Nginx change.

- **Tools.** Each request gets a fresh, stateless MCP server that offers only the reports in the areas switched on.
- **Identity.** The reports run as the administrator who created the access key (`p_actor`), so the database checks that person's access again.
- **HTTPS API.** The same key check, switches, rate limits and activity log. Summaries are the same reports; record lists (calls, first calls, follow-ups, site visits, attendance) come from `public.n8n_records`, which reuses the Reports drill-down's record rules and returns only lead numbers, never customer names, phone numbers or notes. Payroll is never served by the API.
- **Which n8n node.** The **HTTP Request** node with a Bearer Auth credential reads the API. The **MCP Client** node runs a report as an ordinary workflow step, with no AI step, so no report data goes to an AI provider. The **MCP Client Tool** node lets an n8n AI Agent use the same reports.

## Areas

| Area | Reports |
| --- | --- |
| Business reports | `get_business_overview`, `get_deals_summary`, `get_site_visits_summary`, `get_lead_pipeline_summary` |
| Agent performance | `get_agents_summary`, `get_agent_performance`, `compare_agents`, `get_calls_summary` |
| Teams | `get_team_performance` |
| Leads & follow-ups | `get_followups_summary` (optional overdue list), `get_never_worked_leads`. Lead numbers only |
| KPIs | `get_kpi_status` |
| Attendance | `get_attendance_summary` (today's state of each employee), `get_attendance_times` |
| Automation status | `get_auto_assignment_status`, `get_auto_shuffle_status` |
| Payroll (confidential) | `get_authorized_payroll_summary`: totals; each employee's figures only with their own switch |

Every report the Claude connector has must be placed in exactly one area. A test fails otherwise, so a report added later needs a decision for n8n. Reports, arguments, periods (Pakistan time), caps and privacy shaping are the same as for Claude (see [CLAUDE_CONNECTOR.md](CLAUDE_CONNECTOR.md#tools)).

## Security model

| Requirement | How it is met |
| --- | --- |
| Access key | `hdk_n8n_` followed by 43 random characters (32 bytes). It is shown once. Only its SHA-256 is stored, in `crm_private.n8n_keys`, which only the API's service role can reach, through functions. |
| Key limits | Valid 1 to 180 days. At most 3 active keys. An optional address allowlist of up to 10 addresses or ranges. Rotate gives a new key, and the old one stops within 24 hours. Revoke works at once. |
| Who a key reads as | The administrator who created it. If that account is disabled, deleted or re-roled, its keys are revoked at once (trigger on `profiles`), and every request also re-checks the account. |
| Switches | n8n on or off and the areas are checked on every request, not only when n8n lists the tools. A report in an area that is off is refused and logged. |
| Payroll | Allowing payroll, or each employee's figures, needs the administrator's Accounts PIN unlock (the database calls `accounts_gate`). Every payroll read is written to `crm_private.payroll_audit` (`n8n_payroll_read`) before the report runs, so the report fails if that write fails. Administrators get a notice when payroll is allowed and on the first payroll read each day. |
| No arbitrary SQL or changes | Fixed read-only reports with strict inputs. Unknown keys are refused, and values are typed, bounded and pattern-checked. One JSON-RPC message per request. |
| Privacy | Only aggregates, agent names and UIDs, and lead numbers. Never customer names, phones, emails, CNICs, notes, messages or recordings. Internal IDs are removed. |
| Prompt injection | CRM text is cleaned and marked as data. Every argument n8n sends, including arguments an AI Agent made up, is checked by the server. |
| Browsers | A request with an `Origin` header is refused, because n8n calls from its server. |
| Rate limits | `n8nAuth` 30 refused keys per 15 min per address; `n8nCalls` 60 per minute per key; `n8nPayroll` 20 per hour per key. See [RATE_LIMITS.md](RATE_LIMITS.md). |
| Audit | Settings and key changes appear in Audit history (Sign-in and security). Every report, refusal and key refusal is in n8n's activity log, kept 180 days. A report is not answered if its log entry cannot be written. |
| Local safety | With `LOCAL_DEV_ONLY=true`, `N8N_PUBLIC_URL` must be a local address. |
| Separate from Claude | An n8n key is not a Claude token, and a CRM sign-in is not an n8n key. n8n's activity never goes into the Claude connector's log. |

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| `N8N_ENABLED` | `false` | Only `true` mounts the connector and its tab's controls. |
| `N8N_PUBLIC_URL` | none | The CRM's origin, without a path: `https://hdmarketing.tech`. Locally, the API's address that a local n8n can reach, such as `http://localhost:3001`. |
| `RATE_LIMIT_N8N_*` | 30 / 60 / 20 | See [RATE_LIMITS.md](RATE_LIMITS.md). |

## Setting up n8n

1. In the CRM, open **Claude connector → n8n**. Create an access key and copy it; it is shown once. You can restrict it to the n8n server's address.
2. Switch n8n on, choose the areas it may read, and save. Payroll asks for your Accounts PIN.
3. In n8n, either add an **HTTP Request** node (GET `https://hdmarketing.tech/api/n8n/v1/...`, Authentication: Bearer Auth; see [N8N_API.md](N8N_API.md) for endpoints and pagination), or an **MCP Client** node:
   - **Server Transport:** HTTP Streamable.
   - **MCP Endpoint URL:** the address on the tab (`https://hdmarketing.tech/api/n8n/mcp`).
   - **Authentication:** Bearer, with the key.
   - Choose a report (tool) and its arguments, for example `get_agents_summary` with `period: yesterday`.
4. Run the report outside office hours when possible, because heavy reports are slower in the afternoon.

## Local testing

1. Back up the local database (`pg_dump`), then apply `supabase/migrations/113_n8n_connector.sql` to **local** Supabase only.
2. In the root `.env`, set `N8N_ENABLED=true` and `N8N_PUBLIC_URL=http://localhost:3001`, keeping `LOCAL_DEV_ONLY=true`. Start the app.
3. Run n8n locally (for example in Docker) and point an HTTP Request node at `http://host.docker.internal:3001/api/n8n/v1/...` or an MCP Client node at `http://host.docker.internal:3001/api/n8n/mcp`. In Docker, page with "Update a Parameter in Each Request" (`page` = `{{ $response.body.pagination.next_page }}`): `next_url` uses `N8N_PUBLIC_URL`, which a container cannot reach as `localhost`.

Focused tests: `npm test -w server -- n8n-connector-113 n8n-api-113` (in-memory database, synthetic data) and `npm test -w client -- n8n-connector`.

## Release and rollback

Each step needs the owner's approval:

1. A fresh encrypted backup.
2. Apply update 113 to production. It changes no business data. It adds three `crm_private` tables, functions, one trigger on `profiles` and one notification kind.
3. Release the code with `N8N_ENABLED` unset, so the connector stays off.
4. **Switch on.** In the production `server.env`, set `N8N_ENABLED=true` and `N8N_PUBLIC_URL=https://hdmarketing.tech`, then restart the active API slot. The worker is not involved, so do not change `JOBS_ENABLED`.
5. In the CRM, create the key and switch on one area at a time.

**Rollback:**
- To stop n8n at once, switch n8n off on the tab, revoke the key, or set `N8N_ENABLED=false` and restart the API slot.
- Update 113 can stay in place. Nothing depends on it while the connector is off.
