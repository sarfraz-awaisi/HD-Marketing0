import { lazy, Suspense, Component } from "react";
import { Routes, Route, Navigate, Outlet, Link } from "react-router-dom";
import { useAuth } from "./context/AuthContext";
import { Loader } from "./components/common/UI";
import { routeLoaders } from "./lib/routeLoaders";
import Layout from "./components/layout/Layout";
import Login from "./pages/Login";
import AcceptInvitation from "./pages/AcceptInvitation";
const Dashboard = lazy(routeLoaders.Dashboard);
const DeletedLeads = lazy(routeLoaders.DeletedLeads);
const Leads = lazy(routeLoaders.Leads);
const ImportedFiles = lazy(routeLoaders.ImportedFiles);
const LeadDetail = lazy(routeLoaders.LeadDetail);
const LeadPipeline = lazy(routeLoaders.LeadPipeline);
const AgentPipelines = lazy(routeLoaders.AgentPipelines);
const AgentPipeline = lazy(routeLoaders.AgentPipeline);
const NeverAssigned = lazy(routeLoaders.NeverAssigned);
const ProtectedLeads = lazy(routeLoaders.ProtectedLeads);
const AutoShuffle = lazy(routeLoaders.AutoShuffle);
const Teams = lazy(routeLoaders.Teams);
const MyTeam = lazy(routeLoaders.MyTeam);
const Inventory = lazy(routeLoaders.Inventory);
const Dealers = lazy(routeLoaders.Dealers);
const Targets = lazy(routeLoaders.Targets);
const DailyKpis = lazy(routeLoaders.DailyKpis);
const CallReview = lazy(routeLoaders.CallReview);
const Team = lazy(routeLoaders.Team);
const Reports = lazy(routeLoaders.Reports);
const AuditLog = lazy(routeLoaders.AuditLog);
const FollowUps = lazy(routeLoaders.FollowUps);
const SiteVisits = lazy(routeLoaders.SiteVisits);
const RecordsPage = lazy(routeLoaders.RecordsPage);
const Documentation = lazy(routeLoaders.Documentation);
const Accounts = lazy(routeLoaders.Accounts);
const AdminSettings = lazy(routeLoaders.AdminSettings);
const SecurityAlerts = lazy(routeLoaders.SecurityAlerts);
const LoginHistory = lazy(routeLoaders.LoginHistory);
const MetaIntegration = lazy(routeLoaders.MetaIntegration);
const GoogleSheets = lazy(routeLoaders.GoogleSheets);
const IncomingSocial = lazy(routeLoaders.IncomingSocial);
const MyAttendance = lazy(routeLoaders.MyAttendance);
const AttendanceManagement = lazy(routeLoaders.AttendanceManagement);
const MyTasks = lazy(routeLoaders.MyTasks);
const TaskManagement = lazy(routeLoaders.TaskManagement);
const StaffDashboard = lazy(routeLoaders.StaffDashboard);
const MyProfile = lazy(routeLoaders.MyProfile);
const MyNotifications = lazy(routeLoaders.MyNotifications);
const ConnectClaude = lazy(routeLoaders.ConnectClaude);
const ClaudeConnector = lazy(routeLoaders.ClaudeConnector);
// `role` admits one role, `roles` several. The server enforces the same
// rules; this only keeps each workspace to its own pages.
export function Protected({ role, roles }) {
  const { user, loading } = useAuth();
  if (loading) return <Loader variant="app" />;
  if (!user) return <Navigate to="/login" replace />;
  if (user.mfa_required) return <Navigate to="/login" replace />;
  if (role && user.role !== role) return <Navigate to="/" replace />;
  if (roles && !roles.includes(user.role)) return <Navigate to="/" replace />;
  return <Outlet />;
}
// Staff (update 047) have their own overview.
function Home() {
  const { user } = useAuth();
  return user?.role === "staff" ? <StaffDashboard /> : <Dashboard />;
}
// An agent's own Lead pipeline (update 052); administrators choose an
// agent first (update 055).
function Pipeline() {
  const { user } = useAuth();
  return user?.role === "admin" ? <AgentPipelines /> : <LeadPipeline />;
}
class PageLoadError extends Component {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div className="panel">
        <h1>Page could not load</h1>
        <p>Check your connection, then reload this page.</p>
        <button className="button" onClick={() => window.location.reload()}>
          Reload page
        </button>
      </div>
    ) : (
      this.props.children
    );
  }
}
export default function App() {
  return (
    <PageLoadError>
      <Suspense fallback={<Loader variant="app" />}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/accept-invitation" element={<AcceptInvitation />} />
          {/* Update 106: approving a Claude connection (sign-in required). */}
          <Route path="/connect/claude" element={<ConnectClaude />} />
          <Route element={<Protected />}>
            <Route element={<Layout />}>
              <Route index element={<Home />} />
              <Route element={<Protected roles={["admin", "agent"]} />}>
                <Route path="leads" element={<Leads />} />
                <Route path="leads/:id" element={<LeadDetail />} />
                <Route path="leads/pipeline" element={<Pipeline />} />
                {/* One agent's pipeline, for administrators (update 055). */}
                <Route element={<Protected role="admin" />}>
                  <Route
                    path="leads/pipeline/:agent"
                    element={<AgentPipeline />}
                  />
                  {/* Update 084. */}
                  <Route
                    path="leads/never-assigned"
                    element={<NeverAssigned />}
                  />
                  {/* Update 095. */}
                  <Route path="leads/protected" element={<ProtectedLeads />} />
                  {/* Update 096: Shadow Mode only. */}
                  <Route path="leads/auto-shuffle" element={<AutoShuffle />} />
                  {/* Update 098. */}
                  <Route path="teams" element={<Teams />} />
                </Route>
                {/* Update 098: Team Leads; the server refuses anyone else. */}
                <Route element={<Protected role="agent" />}>
                  <Route path="my-team" element={<MyTeam />} />
                </Route>
                <Route path="inventory" element={<Inventory />} />
                <Route path="dealers" element={<Dealers />} />
                <Route
                  path="properties"
                  element={<Navigate to="/inventory" replace />}
                />
                <Route path="documents" element={<Documentation />} />
                <Route path="documents/:id" element={<Documentation />} />
                {/* Daily KPIs (update 070) replace Team and My targets in
                    the menu; earlier sales targets stay at /targets. */}
                <Route path="kpis" element={<DailyKpis />} />
                <Route path="targets" element={<Targets />} />
                {/* Agents see their own numbers as My performance (051). */}
                <Route path="reports" element={<Reports />} />
                <Route path="followups" element={<FollowUps />} />
                <Route path="visits" element={<SiteVisits />} />
                <Route
                  path="deals"
                  element={
                    <RecordsPage
                      entity="deals"
                      title="Deals"
                      description="Track negotiations and record closed business."
                    />
                  }
                />
              </Route>
              <Route path="attendance" element={<MyAttendance />} />
              <Route path="profile" element={<MyProfile />} />
              <Route path="notifications" element={<MyNotifications />} />
              <Route
                path="leave"
                element={<Navigate to="/attendance#leave" replace />}
              />
              <Route element={<Protected roles={["agent", "staff"]} />}>
                <Route path="my-tasks" element={<MyTasks />} />
                <Route
                  path="my-reports"
                  element={<Navigate to="/my-tasks?tab=reports" replace />}
                />
              </Route>
              <Route element={<Protected role="admin" />}>
                <Route path="deleted-leads" element={<DeletedLeads />} />
                <Route path="integrations/meta" element={<MetaIntegration />} />
                <Route path="integrations/sheets" element={<GoogleSheets />} />
                <Route path="incoming-social" element={<IncomingSocial />} />
                <Route
                  path="incoming-social/:id"
                  element={<IncomingSocial />}
                />
                <Route path="accounts" element={<Accounts />} />
                <Route path="settings/security" element={<AdminSettings />} />
                <Route path="tasks" element={<ImportedFiles assignable />} />
                <Route path="calls" element={<CallReview />} />
                <Route path="team" element={<Team />} />
                <Route path="audit" element={<AuditLog />} />
                <Route path="task-management" element={<TaskManagement />} />
                <Route path="security-alerts" element={<SecurityAlerts />} />
                <Route path="login-history" element={<LoginHistory />} />
                <Route path="claude-connector" element={<ClaudeConnector />} />
                <Route
                  path="attendance-management"
                  element={<AttendanceManagement />}
                />
              </Route>
              <Route
                path="*"
                element={
                  <div className="panel">
                    <h1>Page not found</h1>
                    <Link to="/">Return to overview</Link>
                  </div>
                }
              />
            </Route>
          </Route>
        </Routes>
      </Suspense>
    </PageLoadError>
  );
}
