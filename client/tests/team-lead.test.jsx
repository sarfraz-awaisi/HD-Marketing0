import React from "react";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "../src/App";
import { ToastProvider } from "../src/components/common/UI";
import { navigationFor, menuPages } from "../src/components/layout/navigation";
// Update 098: Team management (administrators) and My Team (Team Leads).
// API responses are mocked; the server tests check access in the database.
const mocks = vi.hoisted(() => ({ api: vi.fn(), user: null }));
vi.mock("../src/context/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: false, logout: vi.fn() }),
}));
vi.mock("../src/lib/supabase", () => ({ supabase: null }));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
const ali = "98100000-0000-4000-8000-000000000002",
  omar = "98100000-0000-4000-8000-000000000004",
  noor = "98100000-0000-4000-8000-000000000006",
  A = "98100000-0000-4000-8000-0000000000aa";
const overview = {
  company_pool: 12,
  teams: [
    {
      id: A,
      name: "Team A",
      active: true,
      created_at: "2026-12-01T00:00:00Z",
      lead: { id: ali, name: "Ali Agent", uid: 2, active: true },
      members: [
        {
          id: "m1",
          agent_id: ali,
          name: "Ali Agent",
          uid: 2,
          active: true,
          joined_at: "2026-12-01T00:00:00Z",
          lead: true,
          leads: 3,
        },
        {
          id: "m2",
          agent_id: omar,
          name: "Omar Agent",
          uid: 4,
          active: true,
          joined_at: "2026-12-02T00:00:00Z",
          lead: false,
          leads: 5,
        },
      ],
      history: [
        {
          id: "h1",
          name: "Zain Agent",
          uid: 5,
          joined_at: "2026-11-01T00:00:00Z",
          left_at: "2026-11-20T00:00:00Z",
          moved_to: "Team B",
        },
      ],
      leads: { allocated: 9, waiting: 1, assigned: 8, conflicts: 0 },
      conflicts: [],
    },
  ],
  agents: [
    { id: ali, name: "Ali Agent", uid: 2, active: true, team_id: A },
    { id: omar, name: "Omar Agent", uid: 4, active: true, team_id: A },
    { id: noor, name: "Noor Agent", uid: 6, active: true, team_id: null },
  ],
};
const mine = {
  team: { id: A, name: "Team A" },
  lead: { name: "Ali Agent", uid: 2 },
  members: [
    {
      agent_id: ali,
      name: "Ali Agent",
      uid: 2,
      active: true,
      lead: true,
      leads: 3,
      worked: 2,
      uncalled: 1,
      won: 0,
      followups: 1,
      overdue: 0,
      visits: 0,
      deals: 0,
      today: "checked_in",
    },
    {
      agent_id: omar,
      name: "Omar Agent",
      uid: 4,
      active: true,
      lead: false,
      leads: 5,
      worked: 3,
      uncalled: 2,
      won: 1,
      followups: 2,
      overdue: 1,
      visits: 1,
      deals: 1,
      today: "absent",
    },
  ],
  leads: {
    allocated: 9,
    waiting: 1,
    assigned: 8,
    uncalled: 3,
    won: 1,
    lost: 0,
  },
};
const teamLead = {
  id: "l1",
  lead_no: 41,
  name: "Customer One",
  masked_phone: "+92300•••1234",
  status: "new",
  assigned_agent: omar,
  assigned_name: "Omar Agent",
  last_call_outcome: null,
  last_call_at: null,
};
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value() {
      this.setAttribute("open", "");
    },
  });
});
afterAll(() => {
  delete HTMLDialogElement.prototype.showModal;
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.api.mockImplementation(async (path, options) => {
    if (path === "/teams") return overview;
    if (path.startsWith("/reports/team?"))
      return {
        agents: [{ agent_id: omar, calls: 10, answered: 6, interested: 2 }],
      };
    if (path === `/teams/members/${omar}/move`)
      return options.body.apply
        ? { applied: true }
        : {
            release: 4,
            protected_count: 1,
            protected: [
              {
                id: "p1",
                lead_no: 7,
                name: "Busy lead",
                reason: "Open follow-up",
              },
            ],
            other_leads: 2,
            was_lead: false,
            token: "a".repeat(32),
          };
    if (path === "/my-team") return mine;
    if (path.startsWith("/my-team/leads?"))
      return { data: [teamLead], count: 1, page: 1, limit: 20 };
    if (path === "/my-team/assign")
      return {
        assigned: 0,
        skipped: 0,
        failed: 1,
        results: [
          {
            id: "l1",
            lead_no: 41,
            result: "failed",
            reason: "Protected: an administrator decides",
          },
        ],
      };
    return { data: [], count: 0 };
  });
});
function open(path) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("Team Lead pages (098)", () => {
  it("offers My Team only to the current Team Lead, and Team management only to administrators", () => {
    const paths = (role, team) =>
      menuPages(navigationFor(role, team)).map((p) => p.to);
    expect(paths("agent", { id: A, name: "Team A", lead: true })).toContain(
      "/my-team",
    );
    expect(paths("agent", null)).not.toContain("/my-team");
    expect(paths("agent", null)).not.toContain("/teams");
    expect(paths("admin")).toContain("/teams");
    expect(paths("admin")).not.toContain("/my-team");
    expect(paths("staff")).not.toContain("/teams");
  });

  it("shows teams with members, history, and a move preview that warns before anything moves", async () => {
    mocks.user = {
      id: "98100000-0000-4000-8000-000000000001",
      role: "admin",
      name: "Owner",
    };
    open("/teams");
    expect(
      await screen.findByRole("heading", { name: "Team management" }),
    ).toBeTruthy();
    const panel = screen
      .getByRole("heading", { name: "Team A" })
      .closest("section");
    expect(
      within(panel).getByRole("cell", { name: "Omar Agent" }),
    ).toBeTruthy();
    expect(within(panel).getByText(/Last 30 days/).textContent).toMatch(
      /10 calls, 6 answered, 2 interested/,
    );
    await userEvent.click(
      within(panel).getByRole("button", { name: /Membership history/ }),
    );
    expect(within(panel).getByText(/moved to Team B/)).toBeTruthy();
    await userEvent.click(
      within(panel).getAllByRole("button", { name: "Move or remove" })[1],
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Review the move" }),
    );
    expect(await within(dialog).findByText(/go back to/)).toBeTruthy();
    expect(within(dialog).getByText(/Busy lead: Open follow-up/)).toBeTruthy();
    expect(
      within(dialog).getByRole("button", { name: "Confirm move" }).disabled,
    ).toBe(true);
    expect(mocks.api.mock.calls.filter(([, o]) => o?.body?.apply).length).toBe(
      0,
    );
  });

  it("gives a Team Lead their team's members and leads, and reports leads that stay", async () => {
    mocks.user = {
      id: ali,
      role: "agent",
      name: "Ali Agent",
      team: { id: A, name: "Team A", lead: true },
    };
    open("/my-team");
    expect(await screen.findByRole("heading", { name: "Team A" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "Omar Agent" })).toBeTruthy();
    expect(screen.getByText("2 (1 overdue)")).toBeTruthy();
    await userEvent.click(screen.getByRole("tab", { name: "Team leads" }));
    expect(await screen.findByText("Customer One")).toBeTruthy();
    expect(screen.queryByText(/\+92300\d{7}/)).toBeNull();
    await userEvent.click(
      screen.getByRole("checkbox", { name: "Select all on this page" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Assign to a member" }),
    );
    const dialog = await screen.findByRole("dialog");
    // Update 104: leads being worked on stay for an administrator.
    expect(dialog).toHaveTextContent(
      "Leads being worked on (a pending follow-up, a scheduled site visit, an open deal or a hot latest call)",
    );
    await userEvent.selectOptions(within(dialog).getByRole("combobox"), omar);
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Assign" }),
    );
    expect(
      await within(dialog).findByText(/Protected: an administrator decides/),
    ).toBeTruthy();
    expect(mocks.api).toHaveBeenCalledWith("/my-team/assign", {
      method: "POST",
      body: { lead_ids: ["l1"], agent_id: omar },
    });
  });

  it("tells an agent who leads no team so, without asking the server (104)", async () => {
    mocks.user = { id: omar, role: "agent", name: "Omar Agent", team: null };
    open("/my-team");
    expect(
      await screen.findByRole("heading", { name: "My Team" }),
    ).toBeTruthy();
    expect(screen.getByText(/You do not lead a team now/)).toBeTruthy();
    expect(mocks.api.mock.calls.map(([p]) => p)).not.toContain("/my-team");
  });
});
