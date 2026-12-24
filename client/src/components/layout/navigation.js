import {
  BarChart3,
  Bell,
  BookOpen,
  Building2,
  CalendarCheck,
  CalendarDays,
  ClipboardCheck,
  Clock,
  FileSpreadsheet,
  FileText,
  Handshake,
  Inbox,
  Bot,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  ListOrdered,
  Network,
  PhoneCall,
  Plug,
  ScrollText,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Shuffle,
  Store,
  Target,
  TrendingUp,
  Trash2,
  UserCog,
  UserRound,
  UserX,
  Users,
  UsersRound,
} from "lucide-react";
// Sidebar sections per role. Paths, labels and role access are unchanged from
// the previous flat menu; only the grouping and icons are new. Properties
// became Inventory in update 041 (/properties redirects there). Update 049
// adds the dealer network for administrators and agents (never staff);
// update 051 gives agents My performance, their own reports. A link may
// carry child links, shown under it in a group that opens and closes: an
// agent's My leads holds Assigned leads and the Lead pipeline (update 052),
// an administrator's Leads all leads and the Lead pipeline of each agent
// (update 055) and Never Worked (update 084, named Never assigned until
// update 090; its address is unchanged) and Protected leads (update 095),
// and Integrations Meta Lead Ads and Google Sheets (update 056).
export const adminNavigation = [
  { label: "", links: [["/", "Overview", LayoutDashboard]] },
  {
    label: "Sales",
    links: [
      [
        "/leads",
        "Leads",
        Users,
        [
          ["/leads", "All leads", ListOrdered],
          ["/leads/pipeline", "Lead pipeline", TrendingUp],
          ["/leads/never-assigned", "Never Worked", UserX],
          ["/leads/protected", "Protected leads", ShieldCheck],
          ["/leads/auto-shuffle", "Auto Shuffle", Shuffle],
        ],
      ],
      ["/tasks", "Task assign", FileSpreadsheet],
      ["/incoming-social", "Incoming social leads", Inbox],
      ["/followups", "Follow-ups", Clock],
      ["/visits", "Site visits", CalendarDays],
      ["/deals", "Deals", Handshake],
      ["/calls", "Call review", PhoneCall],
      ["/deleted-leads", "Deleted leads", Trash2],
    ],
  },
  {
    label: "Resources",
    links: [
      ["/inventory", "Inventory", Building2],
      ["/documents", "Documentation & policies", BookOpen],
    ],
  },
  {
    label: "Dealer Affiliate Network",
    links: [["/dealers", "Dealers", Store]],
  },
  {
    label: "Team",
    links: [
      ["/kpis", "Daily KPIs", Target],
      ["/reports", "Reports", BarChart3],
      ["/team", "Employee management", UsersRound],
      // Update 098: sales teams and their Team Leads.
      ["/teams", "Team management", Network],
      ["/attendance", "My attendance", CalendarCheck],
      ["/attendance-management", "Attendance management", ClipboardCheck],
      // Task management (/task-management) is hidden from the menu by the
      // owner's choice; the page, its route and its data are unchanged.
    ],
  },
  {
    label: "Administration",
    links: [
      ["/accounts", "Accounts", UserCog],
      [
        "/integrations/meta",
        "Integrations",
        Plug,
        [
          ["/integrations/meta", "Meta Lead Ads", Plug],
          ["/integrations/sheets", "Google Sheets", FileSpreadsheet],
        ],
      ],
      ["/settings/security", "Admin settings", Settings],
      ["/audit", "Audit history", ScrollText],
      ["/security-alerts", "Security alerts", ShieldAlert],
      ["/login-history", "Login history", KeyRound],
      // Update 106: Claude.ai reads CRM reports (read-only).
      ["/claude-connector", "Claude connector", Bot],
    ],
  },
];
export const agentNavigation = [
  { label: "", links: [["/", "My overview", LayoutDashboard]] },
  {
    label: "Sales",
    links: [
      [
        "/leads",
        "My leads",
        Users,
        [
          ["/leads", "Assigned leads", ListOrdered],
          ["/leads/pipeline", "Lead pipeline", TrendingUp],
        ],
      ],
      ["/followups", "Follow-ups", Clock],
      ["/visits", "Site visits", CalendarDays],
      ["/deals", "My deals", Handshake],
    ],
  },
  {
    label: "Resources",
    links: [
      ["/inventory", "Inventory", Building2],
      ["/documents", "Documentation & policies", BookOpen],
    ],
  },
  {
    label: "Dealer Affiliate Network",
    links: [["/dealers", "My dealers", Store]],
  },
  {
    label: "My work",
    links: [
      ["/my-tasks", "My tasks", ListChecks],
      ["/kpis", "Daily KPIs", Target],
      ["/reports", "My performance", BarChart3],
      ["/attendance", "My attendance", CalendarCheck],
    ],
  },
];
// Update 047: office staff see only their own work, attendance and profile.
export const staffNavigation = [
  { label: "", links: [["/", "My dashboard", LayoutDashboard]] },
  {
    label: "My work",
    links: [
      ["/my-tasks", "My tasks", ListChecks],
      ["/my-reports", "My reports", FileText],
    ],
  },
  {
    label: "Attendance",
    links: [
      ["/attendance", "Attendance", CalendarCheck],
      ["/leave", "Leave requests", CalendarDays],
    ],
  },
  {
    label: "Me",
    links: [
      ["/notifications", "Notifications", Bell],
      ["/profile", "My profile", UserRound],
    ],
  },
];
// Update 098: an agent who leads a team now (the server's /me says so, and
// checks it again on every My Team request) also has My Team under Sales.
const withMyTeam = (navigation) =>
  navigation.map((group) =>
    group.label === "Sales"
      ? {
          ...group,
          links: [...group.links, ["/my-team", "My Team", Network]],
        }
      : group,
  );
export const navigationFor = (role, team = null) =>
  role === "admin"
    ? adminNavigation
    : role === "staff"
      ? staffNavigation
      : team?.lead
        ? withMyTeam(agentNavigation)
        : agentNavigation;
// The bottom tab bar on phones: each role's four most used pages; a fifth
// "More" button opens the full menu.
export const mobileTabsFor = (role) =>
  role === "admin"
    ? [
        ["/", "Overview", LayoutDashboard],
        ["/leads", "Leads", Users],
        ["/followups", "Follow-ups", Clock],
        ["/reports", "Reports", BarChart3],
      ]
    : role === "staff"
      ? [
          ["/", "Home", LayoutDashboard],
          ["/my-tasks", "Tasks", ListChecks],
          ["/attendance", "Attendance", CalendarCheck],
          ["/notifications", "Alerts", Bell],
        ]
      : [
          ["/", "Home", LayoutDashboard],
          ["/leads", "Leads", Users],
          ["/followups", "Follow-ups", Clock],
          ["/visits", "Visits", CalendarDays],
        ];
// Every page a menu offers, child links with their parent's name.
export function menuPages(navigation) {
  return navigation.flatMap((group) =>
    group.links.flatMap(([to, label, , children]) =>
      children
        ? children.map(([childTo, childLabel]) => ({
            to: childTo,
            label: childLabel,
            parent: label,
            section: group.label,
          }))
        : [{ to, label, section: group.label }],
    ),
  );
}
// Section and page names for the breadcrumb: an exact menu match, else the
// menu item the path sits under (for example /leads/:id under Leads).
export function breadcrumb(navigation, pathname) {
  let found = null;
  for (const page of menuPages(navigation)) {
    const exact = pathname === page.to;
    const under = page.to !== "/" && pathname.startsWith(page.to + "/");
    if (exact && !found?.exact) found = { ...page, exact };
    else if (
      under &&
      !found?.exact &&
      (!found || page.to.length > found.to.length)
    )
      found = { ...page, exact };
  }
  if (!found) return [];
  // A page under a child link is named after the parent: Sales › My leads ›
  // Lead details.
  if (!found.exact)
    return [
      found.section,
      found.parent || found.label,
      detailLabel(found.to),
    ].filter(Boolean);
  return [found.section, found.parent, found.label].filter(Boolean);
}
function detailLabel(base) {
  return (
    {
      "/leads": "Lead details",
      "/leads/pipeline": "Agent pipeline",
      "/incoming-social": "Social lead",
      "/documents": "Document",
    }[base] || "Details"
  );
}
