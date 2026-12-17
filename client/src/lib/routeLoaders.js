// Only page code is prefetched; customer data still requires an authorized request.
const once = (load) => {
  let pending;
  return () =>
    (pending ||= load().catch((error) => {
      pending = null;
      throw error;
    }));
};
export const routeLoaders = {
  Dashboard: once(() => import("../pages/admin/Dashboard")),
  DeletedLeads: once(() => import("../pages/admin/DeletedLeads")),
  Leads: once(() => import("../pages/admin/Leads")),
  ImportedFiles: once(() => import("../components/leads/ImportedFiles")),
  LeadDetail: once(() => import("../pages/agent/LeadDetail")),
  LeadPipeline: once(() => import("../pages/agent/LeadPipeline")),
  AgentPipelines: once(() => import("../pages/admin/AgentPipelines")),
  AgentPipeline: once(() => import("../pages/admin/AgentPipeline")),
  NeverAssigned: once(() => import("../pages/admin/NeverAssigned")),
  ProtectedLeads: once(() => import("../pages/admin/ProtectedLeads")),
  AutoShuffle: once(() => import("../pages/admin/AutoShuffle")),
  Teams: once(() => import("../pages/admin/Teams")),
  MyTeam: once(() => import("../pages/agent/MyTeam")),
  Inventory: once(() => import("../pages/shared/Inventory")),
  Dealers: once(() => import("../pages/shared/Dealers")),
  Targets: once(() => import("../pages/admin/Targets")),
  DailyKpis: once(() => import("../pages/shared/DailyKpis")),
  CallReview: once(() => import("../pages/admin/CallReview")),
  Team: once(() => import("../pages/admin/Team")),
  Reports: once(() => import("../pages/admin/Reports")),
  AuditLog: once(() => import("../pages/admin/AuditLog")),
  FollowUps: once(() => import("../pages/agent/FollowUps")),
  SiteVisits: once(() => import("../pages/agent/SiteVisits")),
  RecordsPage: once(() => import("../components/common/RecordsPage")),
  Documentation: once(() => import("../pages/shared/Documentation")),
  Accounts: once(() => import("../pages/admin/Accounts")),
  AdminSettings: once(() => import("../pages/admin/AdminSettings")),
  SecurityAlerts: once(() => import("../pages/admin/SecurityAlerts")),
  LoginHistory: once(() => import("../pages/admin/LoginHistory")),
  MetaIntegration: once(() => import("../pages/admin/MetaIntegration")),
  GoogleSheets: once(() => import("../pages/admin/GoogleSheets")),
  IncomingSocial: once(() => import("../pages/admin/IncomingSocial")),
  MyAttendance: once(() => import("../pages/shared/MyAttendance")),
  AttendanceManagement: once(
    () => import("../pages/admin/AttendanceManagement"),
  ),
  MyTasks: once(() => import("../pages/agent/MyTasks")),
  TaskManagement: once(() => import("../pages/admin/TaskManagement")),
  StaffDashboard: once(() => import("../pages/staff/StaffDashboard")),
  MyProfile: once(() => import("../pages/shared/MyProfile")),
  MyNotifications: once(() => import("../pages/shared/MyNotifications")),
  ConnectClaude: once(() => import("../pages/shared/ConnectClaude")),
  ClaudeConnector: once(() => import("../pages/admin/ClaudeConnector")),
};
const routes = {
  "/": "Dashboard",
  "/leads": "Leads",
  "/leads/pipeline": "LeadPipeline",
  "/leads/protected": "ProtectedLeads",
  "/leads/auto-shuffle": "AutoShuffle",
  "/deleted-leads": "DeletedLeads",
  "/tasks": "ImportedFiles",
  "/inventory": "Inventory",
  "/dealers": "Dealers",
  "/targets": "Targets",
  "/kpis": "DailyKpis",
  "/calls": "CallReview",
  "/team": "Team",
  "/teams": "Teams",
  "/my-team": "MyTeam",
  "/reports": "Reports",
  "/audit": "AuditLog",
  "/followups": "FollowUps",
  "/visits": "SiteVisits",
  "/deals": "RecordsPage",
  "/documents": "Documentation",
  "/accounts": "Accounts",
  "/settings/security": "AdminSettings",
  "/security-alerts": "SecurityAlerts",
  "/login-history": "LoginHistory",
  "/claude-connector": "ClaudeConnector",
  "/integrations/meta": "MetaIntegration",
  "/integrations/sheets": "GoogleSheets",
  "/incoming-social": "IncomingSocial",
  "/attendance": "MyAttendance",
  "/attendance-management": "AttendanceManagement",
  "/my-tasks": "MyTasks",
  "/my-reports": "MyTasks",
  "/leave": "MyAttendance",
  "/profile": "MyProfile",
  "/notifications": "MyNotifications",
  "/task-management": "TaskManagement",
};
export function preloadRoute(path) {
  const connection = navigator.connection;
  if (
    connection?.saveData ||
    ["slow-2g", "2g"].includes(connection?.effectiveType)
  )
    return;
  const load = routeLoaders[routes[path]];
  if (load) void load().catch(() => {});
}
