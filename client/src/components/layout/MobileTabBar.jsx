import { NavLink } from "react-router-dom";
import { Menu } from "lucide-react";
import { preloadRoute } from "../../lib/routeLoaders";
// The bottom tab bar on phones: the role's main pages within thumb reach,
// and More for the full menu. Leads stays lit on a lead's own page.
export default function MobileTabBar({ tabs, menuOpen, onMore, onNavigate }) {
  return (
    <nav className="tabbar" aria-label="Main pages">
      {tabs.map(([to, label, Icon]) => (
        <NavLink
          key={to}
          to={to}
          end={to === "/"}
          className="tabbar-item"
          onPointerDown={() => preloadRoute(to)}
          onClick={onNavigate}
        >
          <span className="tabbar-icon" aria-hidden="true">
            <Icon size={21} />
          </span>
          <span className="tabbar-label">{label}</span>
        </NavLink>
      ))}
      <button
        type="button"
        className={menuOpen ? "tabbar-item active" : "tabbar-item"}
        aria-label="More pages"
        aria-expanded={menuOpen}
        aria-controls="workspace-navigation"
        onClick={onMore}
      >
        <span className="tabbar-icon" aria-hidden="true">
          <Menu size={21} />
        </span>
        <span className="tabbar-label" aria-hidden="true">
          More
        </span>
      </button>
    </nav>
  );
}
