import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import Layout from "../src/components/layout/Layout";
import MobileFilters from "../src/components/common/MobileFilters";
import { Table, ToastProvider } from "../src/components/common/UI";

// Mobile layout: phones get a bottom tab bar (the role's main pages and
// More for the whole menu) and folded filters; touch tablets start with
// the narrow icon menu. Wider screens keep the desktop layout.
const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  auth: { user: null, loading: false, logout: vi.fn() },
}));
vi.mock("../src/context/AuthContext", () => ({ useAuth: () => mocks.auth }));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
vi.mock("../src/lib/supabase", () => ({ supabase: null }));

// A screen of the given width: matchMedia answers the width queries.
function screenWidth(width) {
  window.matchMedia = (query) => {
    const min = /min-width:\s*(\d+)px/.exec(query);
    const max = /max-width:\s*(\d+)px/.exec(query);
    const width_ok =
      (!min || width >= Number(min[1])) && (!max || width <= Number(max[1]));
    return {
      matches: Boolean(
        (min || max) && !query.includes("reduced-motion") && width_ok,
      ),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.api.mockImplementation(async (path) => {
    if (path === "/reminders") return [];
    if (path === "/security-alerts/summary") return { count: 0 };
    return { data: [], count: 0 };
  });
});
afterEach(() => {
  delete window.matchMedia;
});

function workspace(role, path = "/") {
  mocks.auth.user = { id: `mobile-${role}-0000`, role, name: `Test ${role}` };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<Layout />}>
              <Route path="*" element={<p>Workspace page</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("bottom tab bar on phones", () => {
  it.each([
    ["agent", ["Home", "Leads", "Follow-ups", "Visits"]],
    ["admin", ["Overview", "Leads", "Follow-ups", "Reports"]],
    ["staff", ["Home", "Tasks", "Attendance", "Alerts"]],
  ])("gives the %s their main pages and More", async (role, labels) => {
    screenWidth(390);
    workspace(role);
    await screen.findByText("Workspace page");
    const bar = screen.getByRole("navigation", { name: "Main pages" });
    const links = within(bar).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual(labels);
    expect(within(bar).getByRole("button", { name: "More pages" })).toBe(
      within(bar).getAllByRole("button").at(-1),
    );
  });

  it("marks the current page, keeping Leads lit on a lead's own page", async () => {
    screenWidth(390);
    workspace("agent", "/leads/lead-1");
    await screen.findByText("Workspace page");
    const bar = screen.getByRole("navigation", { name: "Main pages" });
    expect(within(bar).getByRole("link", { name: "Leads" })).toHaveClass(
      "active",
    );
    expect(within(bar).getByRole("link", { name: "Home" })).not.toHaveClass(
      "active",
    );
  });

  it("opens and closes the full menu from More", async () => {
    const user = userEvent.setup();
    screenWidth(390);
    const { container } = workspace("agent");
    await screen.findByText("Workspace page");
    const more = screen.getByRole("button", { name: "More pages" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await user.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector("#workspace-navigation")).toHaveClass(
      "open",
    );
    await user.click(more);
    expect(more).toHaveAttribute("aria-expanded", "false");
  });

  it("is not shown on wider screens", async () => {
    screenWidth(1280);
    workspace("agent");
    await screen.findByText("Workspace page");
    expect(
      screen.queryByRole("navigation", { name: "Main pages" }),
    ).not.toBeInTheDocument();
  });
});

describe("menu width on tablets", () => {
  it("starts narrow on a tablet when no choice was made", async () => {
    screenWidth(820);
    const { container } = workspace("agent");
    await screen.findByText("Workspace page");
    expect(container.querySelector(".shell")).toHaveClass("nav-collapsed");
  });

  it("keeps the person's own choice", async () => {
    localStorage.setItem("hd-crm-sidebar-collapsed", "0");
    screenWidth(820);
    const { container } = workspace("agent");
    await screen.findByText("Workspace page");
    expect(container.querySelector(".shell")).not.toHaveClass("nav-collapsed");
  });

  it("stays wide on a desktop", async () => {
    screenWidth(1440);
    const { container } = workspace("agent");
    await screen.findByText("Workspace page");
    expect(container.querySelector(".shell")).not.toHaveClass("nav-collapsed");
  });
});

describe("filters on phones", () => {
  const fields = (
    <MobileFilters count={2}>
      <select aria-label="Filter by temperature">
        <option>All temperatures</option>
      </select>
    </MobileFilters>
  );

  it("folds the filters behind one button showing how many are in use", async () => {
    const user = userEvent.setup();
    screenWidth(390);
    render(fields);
    const toggle = screen.getByRole("button", { name: /Filters/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("2");
    expect(
      screen.queryByRole("combobox", { name: "Filter by temperature" }),
    ).not.toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("combobox", { name: "Filter by temperature" }),
    ).toBeVisible();
  });

  it("shows the filters as before on wider screens", () => {
    screenWidth(1280);
    render(fields);
    expect(
      screen.queryByRole("button", { name: /Filters/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "Filter by temperature" }),
    ).toBeVisible();
  });
});

describe("lists as cards", () => {
  it("labels every cell so a phone can show each row as a card", () => {
    render(
      <Table
        columns={[
          { key: "name", label: "Customer" },
          { key: "status", label: "Status" },
        ]}
        rows={[{ id: "r1", name: "Test Buyer", status: "New" }]}
      />,
    );
    const table = screen.getByRole("table");
    expect(table).toHaveClass("fx-table", "fx-cards");
    expect(screen.getByText("Test Buyer")).toHaveAttribute(
      "data-label",
      "Customer",
    );
    expect(screen.getByText("New")).toHaveAttribute("data-label", "Status");
  });
});
