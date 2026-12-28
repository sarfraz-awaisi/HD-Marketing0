// What n8n may read (update 113): the CRM's read-only reports grouped into
// areas an administrator switches on or off on the n8n tab. All are off at
// first. The reports are the Claude connector's, used as they are (imported,
// never changed here); a report not listed below is not offered to n8n, so
// a report added for Claude later needs its own decision for n8n.
import { TOOLS } from "../mcp/tools.js";

export const AREAS = [
  {
    key: "business",
    label: "Business reports",
    description: "Company overview, deals, site visits and the lead pipeline.",
    tools: [
      "get_business_overview",
      "get_deals_summary",
      "get_site_visits_summary",
      "get_lead_pipeline_summary",
    ],
  },
  {
    key: "agents",
    label: "Agent performance",
    description: "Each agent's numbers, one agent in detail, comparisons and calls.",
    tools: [
      "get_agents_summary",
      "get_agent_performance",
      "compare_agents",
      "get_calls_summary",
    ],
  },
  {
    key: "teams",
    label: "Teams",
    description: "Teams with their combined numbers.",
    tools: ["get_team_performance"],
  },
  {
    key: "leads",
    label: "Leads & follow-ups",
    description:
      "Follow-ups (with the overdue list) and never-worked leads. Lead numbers only, never customer details.",
    tools: ["get_followups_summary", "get_never_worked_leads"],
  },
  {
    key: "kpis",
    label: "KPIs",
    description: "Daily and weekly KPI results and missing entries.",
    tools: ["get_kpi_status"],
  },
  {
    key: "attendance",
    label: "Attendance",
    description:
      "Today's state of each employee (checked in, late, absent, on leave), attendance by period, check-in and check-out times.",
    tools: ["get_attendance_summary", "get_attendance_times"],
  },
  {
    key: "automation",
    label: "Automation status",
    description: "Auto Assign and Auto Shuffle settings and latest runs.",
    tools: ["get_auto_assignment_status", "get_auto_shuffle_status"],
  },
  {
    key: "payroll",
    label: "Payroll (confidential)",
    description:
      "A month's payroll status and totals. Each employee's figures only if that is also allowed. Needs your Accounts PIN to allow.",
    tools: ["get_authorized_payroll_summary"],
  },
];

export const AREA_KEYS = AREAS.map((a) => a.key);
const byTool = new Map(
  AREAS.flatMap((a) => a.tools.map((tool) => [tool, a.key])),
);
export const areaOf = (tool) => byTool.get(tool) ?? null;
export const PAYROLL_TOOL = "get_authorized_payroll_summary";

// n8n's wording where the Claude wording would mislead.
const DESCRIPTIONS = {
  [PAYROLL_TOOL]:
    "Salary & payroll for one month: the payroll's status and totals (employees, gross, deductions, net, problems to fix). Each employee's figures only when asked and only if the CRM allows them for n8n. Confidential.",
};

// The reports n8n can be offered, each with its area.
export const N8N_TOOLS = TOOLS.filter((t) => byTool.has(t.name)).map((t) => ({
  ...t,
  area: byTool.get(t.name),
  description: DESCRIPTIONS[t.name] ?? t.description,
}));

// For the n8n tab: each area with the reports it holds.
export const areaCatalog = () =>
  AREAS.map((a) => ({
    key: a.key,
    label: a.label,
    description: a.description,
    reports: a.tools.map(
      (name) => TOOLS.find((t) => t.name === name)?.title ?? name,
    ),
  }));
