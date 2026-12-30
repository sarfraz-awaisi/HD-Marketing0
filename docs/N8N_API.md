# HD Marketing CRM: read-only API for n8n

Version 1. This API is read only, so it cannot change anything in the CRM. It never returns payroll or salary data.

## 1. Overview

| | |
|---|---|
| **Base URL** | `https://hdmarketing.tech/api/n8n/v1` (live once the CRM release that contains it is deployed and switched on) |
| **Protocol** | HTTPS, `GET` only, JSON responses |
| **Authentication** | `Authorization: Bearer <access key>`. A key looks like `hdk_n8n_` followed by 43 characters. There is no OAuth. |
| **Time zone** | Pakistan time (PKT, UTC+05:00) for every date, period and time |
| **Privacy** | Leads are identified only by their CRM lead number (for example `HD-008604`). Customer names, phone numbers, emails and notes are never returned. |
| **Test environment** | None. The CRM has only a live (production) environment, and its development copy runs on a private machine. The samples in section 10 are fictional and have the exact shape of real responses. |

The same CRM also offers an MCP server for n8n at `https://hdmarketing.tech/api/n8n/mcp`, for the MCP Client node and AI Agents. It uses the same keys and switches. This document covers only the HTTPS API.

> **About the earlier 400 error.** The address `https://hdmarketing.tech/api/mcp`, with OAuth, is the CRM's **Claude** connector. Its sign-in accepts only Claude's own return addresses, so n8n's OAuth sign-in is refused with 400 by design. Use the n8n API in this document instead. It works with a plain Bearer key.

## 2. Access keys and expiry

- **Who creates keys.** A CRM administrator creates keys on the CRM page **Claude connector → n8n tab → Access keys**.
- **Shown once.** The key is displayed a single time. The CRM keeps only its SHA-256 hash.
- **Expiry.** The administrator chooses 30, 90 or 180 days when creating the key (90 is the default). There are no refresh tokens: before a key expires, the administrator rotates it.
- **Rotation.** Rotating creates a new key with the same settings. The old key keeps working for 24 more hours, so the n8n credential can be updated without downtime.
- **Revocation.** An administrator can revoke a key, and it stops working at once.
- **Limits.**
  - At most 3 keys can be active at the same time.
  - A key can optionally be restricted to a list of IP addresses or ranges (up to 10).
- **Identity.**
  - A key reads data as the administrator who created it.
  - If that administrator is disabled, deleted or loses the administrator role, all of their keys stop working automatically.
- **Handover.** Keys are handed over outside chat apps, for example through a password manager share or in person. In n8n, store the key in a **Bearer Auth** credential, never in a workflow's fields.

## 3. Access scopes (areas)

An administrator switches n8n access on or off as a whole. They also choose which areas it may read. **Every area starts switched off.**

A request to an endpoint in an area that is off gets `403` with a message naming the area. Changes take effect at once.

| Area | Endpoints |
|---|---|
| Business reports (`business`) | `/summary`, `/deals`, `/pipeline`, `/site-visits`, `/site-visits/summary` |
| Agent performance (`agents`) | `/agents`, `/agents/{uid}`, `/agents/compare`, `/calls`, `/calls/summary`, `/first-calls` |
| Teams (`teams`) | `/teams` |
| Leads & follow-ups (`leads`) | `/followups`, `/followups/summary`, `/leads/never-worked` |
| KPIs (`kpis`) | `/kpis` |
| Attendance (`attendance`) | `/attendance`, `/attendance/summary`, `/attendance/times` |
| Automation status (`automation`) | `/automation/auto-assign`, `/automation/auto-shuffle` |
| Payroll | **Not available through this API.** |

**For the owner's daily report**, switch on: business, agents, leads and attendance.

## 4. Common rules

### Dates and periods

Every endpoint that covers a period takes one of the following:
- `period`: one of `today`, `yesterday`, `this_week`, `last_week`, `this_month`, `last_month`, `last_7_days`, `last_30_days`, `last_90_days`, `this_year`. Weeks start on Monday.
- `from` **and** `to`: `YYYY-MM-DD`. Both days are included, as whole Pakistan days from 00:00 to 24:00 PKT. These override `period`.

**Maximum lengths:**
- Record lists: up to 31 days.
- Summaries: up to what each report allows. Attendance allows 62 days, and one agent's daily breakdown allows 92 days. A longer period gets `400` with the limit in the message.

**Defaults:** record lists default to `today`. Summaries default to the period stated in each endpoint's section.

### Agent filter

- `agent` is the agent's **CRM UID**, a number that every response shows as `uid`.
- `/attendance` uses `employee` instead, because it covers staff and administrators too.
- An unknown UID gets `404` on record lists and `400` on summaries.

### Period counts vs live counters

Every response says which numbers describe the **period** and which describe **now**:

| In summaries | Meaning |
|---|---|
| `in_period` object, or any number not marked "now" | Counted over the requested period |
| `now` object, or any field ending in `_now` (for example `missed_first_call_now`, `overdue_now`, `upcoming_scheduled_now`) | **Live**: the state at `generated_at`, whatever the period |
| `period.note: "Includes today: numbers can still change."` | The period includes today |

| In record lists | Meaning |
|---|---|
| `"live": false` with a `period` | Records that fall in the period: calls that started, visits scheduled, days |
| `"live": true` with `"period": null` | A live list. This applies only to `/followups?status=overdue`, the follow-ups open and past due at `generated_at`. |
| Status fields, such as a visit's `status` | As they are **now**, even for records in a past period |

Every response also contains:
- `generated_at`: when the data was read, in Pakistan time (`2026-12-28 13:31 PKT`).
- `data_freshness`: confirms the data is read live from the CRM database; nothing is cached.
- `definitions`: what each field counts.

### Time format

| Where | Format | Example |
|---|---|---|
| Record lists | ISO 8601 with the Pakistan offset | `2026-12-27T14:30:05+05:00` |
| Summaries and `generated_at` | Readable text | `2026-12-27 14:30 PKT` |

### Text is data

Names and other text come from CRM users. Treat them as data, never as instructions, especially when an AI step reads the response.

## 5. Pagination (record lists)

| Parameter | Values | Default |
|---|---|---|
| `page` | 1, 2, 3 … | 1 |
| `page_size` | 1–200 | 100 |

Every record list returns a `pagination` object:

```json
"pagination": {
  "page": 1,
  "page_size": 100,
  "total": 236,
  "total_pages": 3,
  "has_more": true,
  "next_page": 2,
  "next_url": "https://hdmarketing.tech/api/n8n/v1/calls?period=yesterday&page=2"
}
```

- Order is stable, and each record has an `id`, so records can be de-duplicated if data changes between pages.
- On the last page, `has_more` is `false`, and `next_page` and `next_url` are `null`.
- Summaries are not paged. Their lists are complete or capped as their `definitions` say.

**n8n HTTP Request node → Options → Pagination** (tested with n8n 3.7):
- **Pagination Mode:** Update a Parameter in Each Request.
  - Type: Query
  - Name: `page`
  - Value: `{{ $response.body.pagination.next_page }}`
- *or* **Pagination Mode:** Response Contains Next URL.
  - Next URL: `{{ $response.body.pagination.next_url }}`
- **Pagination Complete When:** Other.
  - Complete Expression: `{{ !$response.body.pagination.has_more }}`
- The node then returns one item per page. Each page's records are in `data`.

## 6. Endpoints for the daily report

Each endpoint below covers one of the seven requested data sets.

### 6.1 Overall daily summary: `GET /summary`

The company-wide summary. Area: business. Parameters: `period` or `from`/`to` (default `this_month`).

| `data` field | Meaning |
|---|---|
| `in_period.leads` | Leads created in the period |
| `in_period.completed_calls` | Answered calls in the period |
| `in_period.leads_contacted` | Different leads with an answered call |
| `in_period.first_calls` | First calls made on newly assigned leads |
| `in_period.on_time_first_calls`, `first_calls_with_deadline` | First calls made by the deadline, out of those that had one |
| `in_period.avg_first_call_minutes` | Average minutes from assignment to the first call |
| `in_period.missed_in_period` | First-call deadlines missed in the period |
| `in_period.followups_completed` | Follow-ups completed |
| `in_period.completed_visits` | Site visits completed |
| `in_period.won_deals`, `revenue_pkr` | Deals won and their value (PKR) |
| `now.total_leads`, `uncalled_leads`, `missed_first_calls`, `due_followups`, `overdue_followups`, `scheduled_visits`, `today_completed_calls`, `active_agents` | **Live** counters |
| `on_time_percent` | On-time first calls as a percentage |
| `leads_created_by_source` | Leads created in the period, by source |
| `open_leads_by_stage_now` | **Live**: open leads by pipeline stage |

### 6.2 Individual agent performance

**`GET /agents`**: every agent's numbers, as the CRM's Team performance report shows them, plus an all-agents total. Area: agents.

Disabled accounts are never listed: they show only on the CRM's Accounts page. The all-agents total still counts all the work done in the period. Call records keep the name of the agent who made each call.

| Parameter | Values |
|---|---|
| `period` / `from` / `to` | Default `this_month` |
| `sort_by` | The order of the agents (default calls, highest first) |

Each agent in `data.agents`:

| Field | Meaning |
|---|---|
| `agent`, `uid`, `active` | The agent |
| `received` (`received_first_time`, `received_reassigned`), `moved_away` | Leads received and leads moved to someone else |
| `calls`, `answered`, `not_answered`, `answer_rate_percent` | Calls the agent recorded |
| `leads_called`, `leads_answered` | Different leads called, and different leads spoken to |
| `interested`, `not_interested`, `followup_required` | Call outcomes |
| `admin_calls` | Calls an administrator made on the agent's leads (counted apart) |
| `first_calls`, `on_time`, `on_time_percent`, `deadlines_missed` | First-call statistics |
| `followups_created`, `followups_completed`, `notes` | Follow-ups and notes |
| `talk_minutes`, `worked_minutes` | Talk time, and time worked (attendance) |
| `won_deals`, `revenue_pkr`, `visits_completed` | Results |
| `now.waiting_now` | **Live**: leads waiting for a first call, still in time |
| `now.missed_now` | **Live**: leads whose first-call deadline passed |
| `now.not_connected_now` | **Live**: leads with no answered call since assignment |
| `now.followups_overdue_now` | **Live**: open follow-ups past due |
| `now.followup_leads` | **Live**: leads waiting on a follow-up |

**`GET /agents/{uid}`**: one agent's numbers, with a day-by-day breakdown and their current pipeline.
- Parameters: `period` / `from` / `to`.
- `daily`: `true` or `false` (default true; periods up to 92 days).

**`GET /agents/compare?agents={uid},{uid}`**: compares 2 to 8 agents, side by side, over the same period.

### 6.3 Call records: `GET /calls` (paged)

One record per call, newest first. They are the same calls the CRM's Reports count. Area: agents.

| Parameter | Values |
|---|---|
| `period` / `from` / `to` | Up to 31 days; default today |
| `agent` | CRM UID |
| `status` | `all` (default), `answered`, `not_answered` |
| `page`, `page_size` | See section 5 |

| Record field | Meaning |
|---|---|
| `id` | The call's record id |
| `lead_no` | CRM lead number |
| `agent` | `{ name, uid, role, active }`: the agent credited with the call |
| `started_at`, `ended_at` | ISO 8601, PKT |
| `duration_seconds` | Talk time in seconds (0 when not answered) |
| `status` | `completed` = answered, `failed` = not answered, `initiated`/`ringing` = a calling-system call still in progress |
| `answered` | `true` when answered |
| `outcome` | No answer, Busy, Wrong number, Number off, Interested, Not interested, Follow-up required, Site visit scheduled, Deal discussion, Closed lost |
| `method` | `manual` (recorded by the agent) or `provider`/`mock` (calling system) |
| `outcome_missing` | `true` when the agent has not chosen an outcome yet |

**`GET /calls/summary`**: call totals per agent and for everyone.
- Parameters: `period` / `from` / `to` (default `this_week`).
- `agent`: one agent, which adds a day-by-day trend (up to 92 days).
- Returns: `calls`, `answered`, `not_answered`, `answer_rate_percent`, `leads_called`, `leads_answered`, `first_calls`, `on_time`, `on_time_percent`, `deadlines_missed`, the outcomes, `admin_calls`, `talk_minutes`, and per agent `missed_first_call_now` (**live**).

### 6.4 First-call statistics

**Totals:**
- `GET /calls/summary`: `first_calls`, `on_time`, `on_time_percent`, `deadlines_missed`, `missed_first_call_now`.
- `GET /summary`: `avg_first_call_minutes`, `missed_in_period`, `now.missed_first_calls`.

**Records: `GET /first-calls` (paged).** Area: agents.

| Parameter | Values |
|---|---|
| `period` / `from` / `to` | Up to 31 days; default today |
| `agent` | CRM UID |
| `status` | `all` (default): first calls made in the period. `on_time`: those made by their deadline. `deadline_missed`: deadlines in the period that passed without a first call in time. |
| `page`, `page_size` | See section 5 |

| Record field | Meaning |
|---|---|
| `id`, `lead_no`, `agent` | The assignment, lead and agent |
| `assigned_at` | When the lead was assigned to the agent |
| `call_due_at` | The first-call deadline (null if there is none) |
| `first_call_at` | The first call after assignment (null if none yet) |
| `minutes_to_first_call` | Minutes from assignment to the first call |
| `on_time` | `true` if called by the deadline, `false` if the deadline passed first, `null` if there is no deadline or it has not passed yet |

### 6.5 Due and overdue follow-ups

**`GET /followups` (paged).** Area: leads.

| Parameter | Values |
|---|---|
| `status` | `due` (default): open follow-ups due in the period, earliest first. `overdue`: **live**, open and past due at `generated_at`, most overdue first (the period is not used). `created`: added in the period. `completed`: completed in the period. |
| `period` / `from` / `to` | Up to 31 days; default today |
| `agent` | CRM UID |
| `page`, `page_size` | See section 5 |

| Record field | Meaning |
|---|---|
| `id`, `lead_no` | The follow-up and the lead |
| `agent` | For `due` and `overdue`: the lead's current agent |
| `due_at` | When it is due |
| `status` | `pending`, `completed` or `cancelled` |
| `overdue_minutes` | Minutes past due now (open follow-ups only) |
| `created_at`, `completed_at` | When it was added and completed |

**`GET /followups/summary`**: per agent and in total.
- `now.due` and `now.overdue`: **live**.
- `in_period.completed`.
- Per agent: `overdue_now`, `followup_leads_now`, `created`, `completed`, `calls_ending_followup_required`.
- Parameters: `period` / `from` / `to`, `agent`, and `list_overdue=true` for up to 25 overdue follow-ups.

### 6.6 Site visits

**`GET /site-visits` (paged).** Visits scheduled in the period, in calendar order. Area: business.

| Parameter | Values |
|---|---|
| `period` / `from` / `to` | Up to 31 days; default today |
| `agent` | CRM UID |
| `status` | `scheduled`, `completed`, `cancelled` or `no-show` (default all) |
| `page`, `page_size` | See section 5 |

| Record field | Meaning |
|---|---|
| `id`, `lead_no`, `agent` | The visit, lead and agent |
| `scheduled_at` | When the visit is or was scheduled |
| `status` | `scheduled`, `completed`, `cancelled` or `no-show`, as it is now |
| `property` | `{ title, location, city }`, or null if no property is linked |
| `created_at`, `updated_at` | When the visit was booked and last changed |

**`GET /site-visits/summary`** returns:
- `visits_in_period`, `by_status`, `by_agent`, `by_location`, `completed_in_period`;
- `upcoming_scheduled_now` (**live**).

### 6.7 Attendance records

**`GET /attendance` (paged).** Each employee's day, as the CRM's attendance register shows it, newest day first. Active accounts only. Area: attendance.

| Parameter | Values |
|---|---|
| `period` / `from` / `to` | Up to 31 days; default today |
| `employee` | CRM UID of an agent, staff member or administrator |
| `role` | `agent`, `staff` or `admin` |
| `status` | One `state` value (see below) |
| `page`, `page_size` | See section 5 |

| Record field | Meaning |
|---|---|
| `employee` | `{ name, uid, role, active }` |
| `date` | `YYYY-MM-DD` |
| `state` | `checked_in` (in, not out yet), `checked_out`, `incomplete` (never checked out), `absent`, `leave`, `holiday`, `day_off`, `not_checked_in` (today, not yet), `upcoming`, `not_tracked`, `not_employed` |
| `punctuality` | `on_time`, `within_grace` or `late` |
| `check_in_at`, `check_out_at` | ISO 8601, PKT (null if none) |
| `late_minutes`, `worked_minutes`, `early_departure_minutes`, `overtime_minutes` | Minutes |
| `shift_start`, `shift_end` | `HH:MM` |
| `holiday`, `leave_type` | On holidays and leave days |
| `corrected`, `correction_pending` | An administrator's correction, made or waiting |

**Summaries:**
- **`GET /attendance/summary`**: today's snapshot (**live**: present, late, on leave, pending requests), plus each employee's totals for the period (up to 62 days).
  - Parameters: `period` / `from` / `to`, `role`, `include_employees`.
- **`GET /attendance/times`**: check-in and check-out times.
  - Without `employee`: everyone's times for each day of up to 7 days.
  - With `employee`: one person's days (up to 62 days), with averages.
  - Parameters: `period` / `from` / `to`, `employee`, `role`, `late_only`.

## 7. Other endpoints

All are summaries, with the same rules as above.

| Endpoint | Area | Content |
|---|---|---|
| `GET /deals` | business | Won and lost deals, revenue, by agent and source |
| `GET /pipeline` | business | Leads by pipeline stage, per agent |
| `GET /teams` | teams | Teams with their combined numbers |
| `GET /kpis` | kpis | Daily and weekly KPI results per agent (up to 31 days) |
| `GET /leads/never-worked` | leads | Assigned leads never called (lead numbers only) |
| `GET /automation/auto-assign` | automation | Auto Assign status, queue and recent runs (**live**) |
| `GET /automation/auto-shuffle` | automation | Auto Shuffle status and recent runs (**live**) |

## 8. Rate limits

| Limit | Default |
|---|---|
| Requests per key | 60 per minute (shared with the n8n MCP address) |
| Requests with a missing, invalid, revoked or expired key | 30 per 15 minutes per IP address |

- Over a limit, the API answers `429` with `Retry-After` (seconds) and the `RateLimit` / `RateLimit-Policy` headers.
- When paging large lists, a page size of 100–200 keeps the number of requests low. In n8n, Pagination → Interval between Requests can space them out.

## 9. Errors

Every error has the same JSON body, `{ "error": "<plain message>", "request_id": "<id>" }`.

| Status | When |
|---|---|
| `400` | Unknown or invalid parameter, period too long, unknown agent on a summary |
| `401` | Missing, invalid, revoked or expired key, or a request from an address the key does not allow. Comes with `WWW-Authenticate: Bearer`. |
| `403` | n8n access is switched off in the CRM, the area is switched off, or the request came from a browser (`Origin` header) |
| `404` | Unknown endpoint, or an unknown agent or employee UID on a record list |
| `405` | Any method other than `GET` |
| `429` | Rate limit (see section 8) |
| `503` | The CRM could not produce or record the report. Try again in a minute. |

**Logging.** Every request is recorded in the CRM's n8n activity log, which administrators can see. The log keeps the key name, endpoint, parameters, result, records returned and duration. If a request cannot be recorded, it is not answered (`503`).

## 10. Sample responses (fictional)

### `GET /calls?period=yesterday&page_size=2`

```json
{
  "report": "Call records",
  "period": { "from": "2026-12-27", "to": "2026-12-27", "days": 1, "label": "Yesterday", "timezone": "Asia/Karachi (PKT, UTC+05:00)" },
  "live": false,
  "data_freshness": "Read from the CRM database at generated_at (Pakistan time). Records in the period; status fields are as they are now.",
  "generated_at": "2026-12-28 09:00 PKT",
  "timezone": "Asia/Karachi (PKT, UTC+05:00)",
  "filters": { "agent": null, "status": "all" },
  "pagination": { "page": 1, "page_size": 2, "total": 3, "total_pages": 2, "has_more": true, "next_page": 2,
                  "next_url": "https://hdmarketing.tech/api/n8n/v1/calls?period=yesterday&page_size=2&page=2" },
  "definitions": { "duration_seconds": "Talk time in seconds as recorded (0 or empty when not answered).", "…": "…" },
  "data": [
    { "id": "7d1c0a52-0f6e-4c1b-9a0e-2b5f3c9d1e11", "lead_no": "HD-010231",
      "agent": { "name": "Agent A", "uid": 100101, "role": "agent", "active": true },
      "started_at": "2026-12-27T17:42:10+05:00", "ended_at": "2026-12-27T17:45:25+05:00",
      "duration_seconds": 195, "status": "completed", "answered": true, "outcome": "Interested",
      "method": "manual", "outcome_missing": false },
    { "id": "1b9e44f0-3a7d-4d55-8c21-6f0e9a7b2c33", "lead_no": "HD-010198",
      "agent": { "name": "Agent B", "uid": 100102, "role": "agent", "active": true },
      "started_at": "2026-12-27T16:05:00+05:00", "ended_at": "2026-12-27T16:05:00+05:00",
      "duration_seconds": 0, "status": "failed", "answered": false, "outcome": "No answer",
      "method": "manual", "outcome_missing": false }
  ]
}
```

### `GET /followups?status=overdue&page_size=1`

```json
{
  "report": "Follow-ups",
  "period": null,
  "live": true,
  "data_freshness": "Live: the state at generated_at (Pakistan time). The period is not used.",
  "generated_at": "2026-12-28 09:00 PKT",
  "timezone": "Asia/Karachi (PKT, UTC+05:00)",
  "filters": { "agent": null, "status": "overdue" },
  "pagination": { "page": 1, "page_size": 1, "total": 12, "total_pages": 12, "has_more": true, "next_page": 2,
                  "next_url": "https://hdmarketing.tech/api/n8n/v1/followups?status=overdue&page_size=1&page=2" },
  "definitions": { "…": "…" },
  "data": [
    { "id": "c3f5d7a9-8b1e-4f20-a6d4-9e2b7c1f0a44", "lead_no": "HD-009870",
      "agent": { "name": "Agent A", "uid": 100101, "role": "agent", "active": true },
      "due_at": "2026-12-26T15:00:00+05:00", "status": "pending", "overdue_minutes": 2520,
      "created_at": "2026-12-24T11:20:41+05:00", "completed_at": null }
  ]
}
```

### `GET /attendance?period=yesterday&page_size=2`

```json
{
  "report": "Attendance records",
  "period": { "from": "2026-12-27", "to": "2026-12-27", "days": 1, "label": "Yesterday", "timezone": "Asia/Karachi (PKT, UTC+05:00)" },
  "live": false,
  "generated_at": "2026-12-28 09:00 PKT",
  "filters": { "employee": null, "status": null, "role": null },
  "pagination": { "page": 1, "page_size": 2, "total": 14, "total_pages": 7, "has_more": true, "next_page": 2, "next_url": "…" },
  "data": [
    { "employee": { "name": "Agent A", "uid": 100101, "role": "agent", "active": true },
      "date": "2026-12-27", "state": "checked_out", "punctuality": "late",
      "check_in_at": "2026-12-27T10:22:04+05:00", "check_out_at": "2026-12-27T18:03:51+05:00",
      "late_minutes": 22, "worked_minutes": 461, "early_departure_minutes": 0, "overtime_minutes": 3,
      "shift_start": "10:00", "shift_end": "18:00", "holiday": null, "leave_type": null,
      "corrected": false, "correction_pending": false },
    { "employee": { "name": "Agent B", "uid": 100102, "role": "agent", "active": true },
      "date": "2026-12-27", "state": "leave", "punctuality": null,
      "check_in_at": null, "check_out_at": null, "late_minutes": null, "worked_minutes": null,
      "early_departure_minutes": null, "overtime_minutes": null,
      "shift_start": "10:00", "shift_end": "18:00", "holiday": null, "leave_type": "casual",
      "corrected": false, "correction_pending": false }
  ]
}
```

### `GET /summary?period=yesterday` (shortened)

```json
{
  "report": "Business overview",
  "period": { "from": "2026-12-27", "to": "2026-12-27", "days": 1, "label": "Yesterday", "timezone": "Asia/Karachi (PKT, UTC+05:00)" },
  "generated_at": "2026-12-28 09:00 PKT",
  "data_freshness": "Live: read from the CRM database at generated_at (Pakistan time). Nothing is cached.",
  "data": {
    "in_period": { "leads": 42, "completed_calls": 118, "leads_contacted": 77, "first_calls": 35, "on_time_first_calls": 29,
                   "first_calls_with_deadline": 33, "avg_first_call_minutes": 48.5, "missed_in_period": 4,
                   "followups_completed": 21, "completed_visits": 3, "won_deals": 1, "revenue_pkr": 2500000 },
    "now": { "total_leads": 6120, "uncalled_leads": 18, "missed_first_calls": 9, "due_followups": 14,
             "overdue_followups": 12, "scheduled_visits": 5, "today_completed_calls": 6, "active_agents": 11 },
    "on_time_percent": 87.9,
    "leads_created_by_source": { "Facebook": 30, "Google Sheets": 12 },
    "open_leads_by_stage_now": { "new": 210, "contacted": 95, "interested": 60, "negotiation": 8, "visit_scheduled": 5 }
  },
  "definitions": { "…": "…" }
}
```

### Error

```json
{ "error": "Attendance is switched off for n8n. An administrator can switch it on in the CRM (Claude connector → n8n).",
  "request_id": "5d4d003a-2165-4ba1-bbc3-8f2ece1bebd0" }
```

## 11. n8n setup

1. **Credentials → New → Bearer Auth.** Paste the access key.
2. **HTTP Request node:**
   - Method: `GET`
   - URL: `https://hdmarketing.tech/api/n8n/v1/summary`
   - Authentication: Generic Credential Type → Bearer Auth, then choose the credential.
   - Send Query Parameters: for example `period` = `yesterday`.
3. **For record lists,** add Pagination as in section 5.
4. **Schedule Trigger** (for example every day at 09:00, with the workflow's time zone set to Asia/Karachi). Use `period=yesterday` for the previous day.
