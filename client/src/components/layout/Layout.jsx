import { formatLeadNo } from "../../lib/formatLeadNo";
import {
  NavLink,
  Outlet,
  useLocation,
  useNavigationType,
} from "react-router-dom";
import { Suspense, useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  LogOut,
  Menu,
  Bell,
  X,
  ChevronDown,
  PanelLeftClose,
  PanelLeftOpen,
  PhoneCall,
  ExternalLink,
} from "lucide-react";
import { useAuth } from "../../context/AuthContext";
import { api, date } from "../../lib/api";
import { preloadRoute } from "../../lib/routeLoaders";
import { Button, ErrorBox, Loader } from "../common/UI";
import AccountUid from "../accounts/AccountUid";
import IdleGuard from "../common/IdleGuard";
import { useSecurityAlertSummary } from "../../lib/securityAlerts";
import { useMetaSummary, metaApi, platformLabel } from "../../lib/meta";
import { POLL } from "../../lib/polling";
import { breadcrumb, mobileTabsFor, navigationFor } from "./navigation";
import MobileTabBar from "./MobileTabBar";
import { usePhone } from "../../lib/useMediaQuery";
import { roleLabel, workDaysText } from "../../lib/roles";
import { clockLabel } from "../../lib/attendance";
// The separate Telesales CRM, opened in a new tab from every role's top bar.
export const TELESALES_URL = "https://hd-telesales.vercel.app/";
// The collapsed sidebar is a per-browser preference; storage can be blocked.
const collapseKey = "hd-crm-sidebar-collapsed";
function storedCollapse() {
  try {
    const stored = localStorage.getItem(collapseKey);
    if (stored !== null) return stored === "1";
  } catch {
    /* No stored choice to read. */
  }
  // No choice yet: tablets start with the narrow icon menu, leaving the
  // page more room.
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(min-width: 801px) and (max-width: 1180px)").matches
  );
}
export default function Layout() {
  const { user, logout } = useAuth();
  const security = useSecurityAlertSummary(user.role === "admin");
  const social = useMetaSummary(user);
  const { pathname } = useLocation();
  const navigationType = useNavigationType();
  const phone = usePhone();
  const [open, setOpen] = useState(false),
    [notices, setNotices] = useState(false),
    [profile, setProfile] = useState(false),
    [noticeError, setNoticeError] = useState(""),
    [dismissing, setDismissing] = useState(null),
    [collapsed, setCollapsed] = useState(storedCollapse);
  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(collapseKey, next ? "1" : "0");
    } catch {
      /* The preference simply is not remembered. */
    }
  }
  useEffect(() => {
    const close = (event) => {
      if (event.key === "Escape") {
        setOpen(false);
        setNotices(false);
        setProfile(false);
      }
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, []);
  // On a phone a newly opened page starts at its top; Back keeps the
  // browser's own scroll position, and turning the phone changes nothing.
  const scrollRule = useRef({ phone, navigationType });
  scrollRule.current = { phone, navigationType };
  useEffect(() => {
    const { phone: small, navigationType: how } = scrollRule.current;
    if (small && how !== "POP") window.scrollTo?.(0, 0);
  }, [pathname]);
  function closeAll() {
    setOpen(false);
    setNotices(false);
    setProfile(false);
  }
  // A press anywhere outside an open menu (and its own button) closes it.
  const bellButton = useRef(null),
    noticePanel = useRef(null),
    profileButton = useRef(null),
    profilePanel = useRef(null);
  useEffect(() => {
    if (!notices && !profile) return;
    const outside = (event) => {
      const inside = (...refs) =>
        refs.some((ref) => ref.current?.contains(event.target));
      if (notices && !inside(bellButton, noticePanel)) setNotices(false);
      if (profile && !inside(profileButton, profilePanel)) setProfile(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [notices, profile]);
  const inbox = useQuery({
    queryKey: ["notifications"],
    queryFn: ({ signal }) => api("/notifications", { signal }),
    refetchInterval: POLL.notifications,
  });
  // Until database update 038 is installed, keep showing follow-up reminders.
  const legacy = inbox.error?.status === 503;
  const q = useQuery({
    queryKey: ["reminders"],
    queryFn: ({ signal }) => api("/reminders", { signal }),
    refetchInterval: POLL.reminders,
    enabled: legacy,
  });
  const qc = useQueryClient();
  const unread =
    (legacy ? q.data?.length || 0 : inbox.data?.unread || 0) +
    (social.data?.notifications?.length || 0);
  async function markRead(ids) {
    setNoticeError("");
    try {
      await api("/notifications/read", {
        method: "POST",
        body: ids ? { ids } : {},
      });
      qc.invalidateQueries({ queryKey: ["notifications"] });
    } catch (error) {
      setNoticeError(error.message);
    }
  }
  const navigation = navigationFor(user.role, user.team);
  // Update 047: department, job title and shift, read when the panel opens.
  const details = useQuery({
    queryKey: ["my-profile"],
    queryFn: ({ signal }) => api("/profile", { signal }),
    enabled: profile,
    retry: false,
  });
  const trail = breadcrumb(navigation, pathname);
  // One menu link. Child links match their own page exactly; `active`
  // also marks a child for pages under it, such as a lead's details.
  const navLink = (to, label, Icon, { child = false, active } = {}) => (
    <NavLink
      end={to === "/" || child}
      key={to}
      className={
        child
          ? ({ isActive }) =>
              "fx-nav nav-child" + ((active ?? isActive) ? " active" : "")
          : "fx-nav"
      }
      to={to}
      title={collapsed ? label : undefined}
      onPointerEnter={() => preloadRoute(to)}
      onFocus={() => preloadRoute(to)}
      onClick={() => setOpen(false)}
    >
      <Icon size={18} aria-hidden="true" />
      <span className="nav-text">{label}</span>
      {to === "/incoming-social" && social.data?.unassigned > 0 && (
        <span
          className="nav-count"
          aria-label={`${social.data.unassigned} unassigned social leads`}
        >
          {social.data.unassigned}
        </span>
      )}
      {to === "/security-alerts" && security.data?.count != null && (
        <span
          className="nav-count"
          aria-label={`${security.data.count} unreviewed security alerts`}
        >
          {security.data.count}
        </span>
      )}
    </NavLink>
  );
  async function signOut() {
    await logout();
    qc.clear();
  }
  return (
    <div
      className={
        "shell" +
        (collapsed ? " nav-collapsed" : "") +
        (phone ? " has-tabbar" : "")
      }
    >
      <IdleGuard />
      {open && (
        <button
          className="nav-backdrop"
          aria-label="Close navigation backdrop"
          onClick={() => setOpen(false)}
        />
      )}
      <aside
        id="workspace-navigation"
        className={open ? "sidebar open" : "sidebar"}
      >
        <button
          className="icon-button sidebar-close"
          aria-label="Close navigation"
          onClick={() => setOpen(false)}
        >
          <X size={20} />
        </button>
        <NavLink
          className="brand"
          to="/"
          aria-label="HD Marketing home"
          onClick={() => setOpen(false)}
        >
          <b>HD</b>
          <span>
            MARKETING<small>REAL ESTATE CRM</small>
          </span>
        </NavLink>
        <nav aria-label="Workspace">
          {navigation.map((group) => (
            <div className="nav-group" key={group.label || "home"}>
              {group.label && (
                <span className="nav-label" aria-hidden="true">
                  {group.label}
                </span>
              )}
              {group.links.map(([to, label, Icon, children]) =>
                children ? (
                  <NavGroup
                    key={to}
                    label={label}
                    Icon={Icon}
                    links={children}
                    collapsed={collapsed}
                    pathname={pathname}
                    renderLink={navLink}
                  />
                ) : (
                  navLink(to, label, Icon)
                ),
              )}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <button
            type="button"
            className="nav-signout"
            title={collapsed ? "Sign out" : undefined}
            onClick={signOut}
          >
            <LogOut size={18} aria-hidden="true" />
            <span className="nav-text">Sign out</span>
          </button>
          <p className="sidebar-meta">
            <span className="status-dot" aria-hidden="true" />
            <span className="nav-text">Secure workspace · Asia/Karachi</span>
          </p>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div className="topbar-start">
            <button
              className="icon-button menu"
              aria-label="Toggle navigation"
              aria-expanded={open}
              aria-controls="workspace-navigation"
              onClick={() => setOpen(!open)}
            >
              <Menu size={20} />
            </button>
            <button
              type="button"
              className="icon-button sidebar-collapse"
              aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              aria-pressed={collapsed}
              aria-controls="workspace-navigation"
              onClick={toggleCollapsed}
            >
              {collapsed ? (
                <PanelLeftOpen size={19} />
              ) : (
                <PanelLeftClose size={19} />
              )}
            </button>
            <nav className="breadcrumbs" aria-label="Breadcrumb">
              <ol>
                <li>HD Marketing</li>
                {trail.map((item, i) => (
                  <li
                    key={item + i}
                    aria-current={i === trail.length - 1 ? "page" : undefined}
                  >
                    {item}
                  </li>
                ))}
              </ol>
            </nav>
          </div>
          <div className="top-actions">
            <a
              className="telesales-link"
              href={TELESALES_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Telesales CRM (opens in a new tab)"
            >
              <PhoneCall size={16} aria-hidden="true" />
              <span className="telesales-link__text">Telesales</span>
              <ExternalLink
                size={13}
                aria-hidden="true"
                className="telesales-link__out"
              />
            </a>
            <button
              ref={bellButton}
              className="icon-button top-icon fx-bell"
              aria-label={
                unread
                  ? `View notifications, ${unread} unread`
                  : "View notifications"
              }
              aria-expanded={notices}
              aria-controls="workspace-reminders"
              onClick={() => {
                setNotices(!notices);
                setProfile(false);
              }}
            >
              <Bell size={18} />
              {unread > 0 && (
                <i key={unread} className="fx-unread">
                  {unread > 99 ? "99+" : unread}
                </i>
              )}
            </button>
            <button
              ref={profileButton}
              type="button"
              className="profile-trigger"
              aria-label={`My profile: ${user.name}`}
              aria-expanded={profile}
              aria-controls="workspace-profile"
              onClick={() => {
                setProfile(!profile);
                setNotices(false);
              }}
            >
              <span className="avatar" aria-hidden="true">
                {user.name.charAt(0)}
              </span>
              <span className="identity">
                <b>{user.name}</b>
                <small>
                  {user.role}
                  {user.uid ? ` · UID ${user.uid}` : ""}
                </small>
              </span>
              <ChevronDown
                size={16}
                className="profile-chevron"
                aria-hidden="true"
              />
            </button>
          </div>
        </header>
        {notices && (
          <div
            ref={noticePanel}
            id="workspace-reminders"
            className="notification-panel"
          >
            <div className="notification-head">
              <h3>Notifications</h3>
              {!legacy && inbox.data?.unread > 0 && (
                <Button variant="secondary" onClick={() => markRead()}>
                  Mark all read
                </Button>
              )}
            </div>
            {!legacy && (
              <>
                <ErrorBox error={inbox.error} />
                {inbox.data?.data?.length ? (
                  <ul className="notification-list">
                    {inbox.data.data.map((n) => (
                      <li key={n.id} className={n.read_at ? "" : "unread"}>
                        <div>
                          {n.link ? (
                            <NavLink
                              to={n.link}
                              onClick={() => {
                                setNotices(false);
                                if (!n.read_at) markRead([n.id]);
                              }}
                            >
                              {n.title}
                            </NavLink>
                          ) : (
                            <b>{n.title}</b>
                          )}
                          {n.body && <p>{n.body}</p>}
                          <small>{date(n.updated_at)}</small>
                        </div>
                        {!n.read_at && (
                          <Button
                            variant="secondary"
                            aria-label={`Mark read: ${n.title}`}
                            onClick={() => markRead([n.id])}
                          >
                            Mark read
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  !inbox.isPending &&
                  !inbox.error && <p>No notifications yet.</p>
                )}
              </>
            )}
            {legacy && <h3>Follow-up reminders</h3>}
            {user.role === "admin" && (
              <>
                <h3>Social enquiries</h3>
                <ErrorBox error={social.error} />
                {social.data?.notifications?.map((n) => (
                  <div key={n.id}>
                    <NavLink
                      to={"/incoming-social/" + n.id}
                      onClick={() => setNotices(false)}
                    >
                      {platformLabel(n.platform)} · {n.name}
                    </NavLink>
                    <Button
                      variant="secondary"
                      disabled={dismissing !== null}
                      onClick={async () => {
                        setDismissing(n.id);
                        try {
                          await api(`${metaApi}/notices/${n.id}/read`, {
                            method: "POST",
                            body: {},
                          });
                          qc.invalidateQueries({ queryKey: ["meta-summary"] });
                        } catch (e) {
                          setNoticeError(e.message);
                        } finally {
                          setDismissing(null);
                        }
                      }}
                    >
                      Dismiss
                    </Button>
                  </div>
                ))}
              </>
            )}
            <ErrorBox error={noticeError || (legacy && q.error)} />
            {!legacy ? null : q.data?.length ? (
              q.data.map((r) => (
                <div key={r.id}>
                  <span>
                    {formatLeadNo(r.followups?.leads?.lead_no)} · Follow-up due{" "}
                    {date(r.due_at)}
                  </span>
                  <Button
                    variant="secondary"
                    disabled={dismissing !== null}
                    onClick={async () => {
                      setNoticeError("");
                      setDismissing(r.id);
                      try {
                        await api("/reminders/" + r.id, { method: "PATCH" });
                        qc.invalidateQueries({ queryKey: ["reminders"] });
                      } catch (error) {
                        setNoticeError(error.message);
                      } finally {
                        setDismissing(null);
                      }
                    }}
                  >
                    {dismissing === r.id ? "Dismissing…" : "Dismiss"}
                  </Button>
                </div>
              ))
            ) : (
              <p>No unread reminders.</p>
            )}
          </div>
        )}
        {profile && (
          <section
            ref={profilePanel}
            id="workspace-profile"
            className="notification-panel profile-panel"
            aria-labelledby="workspace-profile-title"
          >
            <h3 id="workspace-profile-title">My profile</h3>
            <dl className="profile-details">
              {[
                ["Name", user.name],
                ["Email", user.email || "—"],
                ["Role", roleLabel(user.role)],
                ["Employee UID", <AccountUid uid={user.uid} />],
                ...(details.data
                  ? [
                      ["Department", details.data.department || "—"],
                      ["Job title", details.data.job_title || "—"],
                      [
                        "Shift",
                        details.data.shift?.shift_start
                          ? `${clockLabel(details.data.shift.shift_start)} – ${clockLabel(details.data.shift.shift_end)} · ${workDaysText(details.data.shift.work_days)}`
                          : "—",
                      ],
                    ]
                  : []),
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <p className="field-hint">
              Your UID is assigned by an administrator and cannot be changed.
            </p>
            <footer className="profile-actions">
              <Button variant="secondary" onClick={signOut}>
                <LogOut size={16} aria-hidden="true" />
                Sign out
              </Button>
            </footer>
          </section>
        )}
        <main>
          <div className="fx-page" key={pathname}>
            {/* A page opening for the first time keeps the menu and top bar
                and shows its skeleton here. */}
            <Suspense fallback={<Loader variant="page" />}>
              <Outlet />
            </Suspense>
          </div>
        </main>
        <footer className="watermark">
          HD Marketing · {user.name} · {user.id.slice(0, 8)}
        </footer>
      </div>
      {/* Phones: the open notifications or profile panel rises from the
          bottom over a dimmed page; a press on the page closes it. */}
      {phone && (notices || profile) && (
        <div className="sheet-backdrop" aria-hidden="true" />
      )}
      {phone && (
        <MobileTabBar
          tabs={mobileTabsFor(user.role)}
          menuOpen={open}
          onMore={() => {
            const next = !open;
            closeAll();
            setOpen(next);
          }}
          onNavigate={closeAll}
        />
      )}
    </div>
  );
}
// A menu link with child links (update 052): its button opens and closes
// them, and the group opens by itself when one of its pages is shown. The
// narrow, icon-only menu shows the child links on their own.
function NavGroup({ label, Icon, links, collapsed, pathname, renderLink }) {
  const matches = links
    .map(([to]) => to)
    .filter((to) => pathname === to || pathname.startsWith(to + "/"));
  const current =
    matches.find((to) => to === pathname) ||
    matches.sort((a, b) => b.length - a.length)[0];
  const [open, setOpen] = useState(true);
  useEffect(() => {
    if (current) setOpen(true);
  }, [current]);
  const id = useId();
  const children = links.map(([to, childLabel, ChildIcon]) =>
    renderLink(to, childLabel, ChildIcon, {
      child: true,
      active: to === current,
    }),
  );
  if (collapsed) return children;
  return (
    <div className="nav-parent-group">
      <button
        type="button"
        className="fx-nav nav-parent"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon size={18} aria-hidden="true" />
        <span className="nav-text">{label}</span>
        <ChevronDown size={16} className="nav-caret" aria-hidden="true" />
      </button>
      <div id={id} className="nav-children" hidden={!open}>
        {children}
      </div>
    </div>
  );
}
