import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "../src/App";
import { ToastProvider } from "../src/components/common/UI";
import { callOutcomes } from "../src/lib/calls";
// Update 057: administrators' All leads. API responses are mocked; the
// server tests check the search, filters, counts and assignment rules.
const mocks = vi.hoisted(() => ({ api: vi.fn(), user: null }));
vi.mock("../src/context/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: false, logout: vi.fn() }),
}));
vi.mock("../src/lib/supabase", () => ({ supabase: null }));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
const owner = {
  id: "57200000-0000-4000-8000-0000000000a1",
  role: "admin",
  name: "Owner",
  active: true,
};
const ali = {
  id: "57200000-0000-4000-8000-0000000000a2",
  role: "agent",
  name: "Ali Agent",
  active: true,
};
const sara = {
  id: "57200000-0000-4000-8000-0000000000a3",
  role: "agent",
  name: "Sara Agent",
  active: true,
};
const sheet = "57200000-0000-4000-8000-0000000000f1";
const lead = (n, extra = {}) => ({
  id: `57200000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  lead_no: 900 + n,
  name: `Customer ${n}`,
  email: `customer${n}@example.com`,
  phone: "+9230099000" + String(n).padStart(2, "0"),
  masked_phone: "+92******0" + n,
  status: "new",
  source: "Meta",
  import_id: sheet,
  assigned_agent: null,
  assigned_name: null,
  assigned_active: null,
  created_at: "2026-11-09T08:00:00Z",
  assigned_at: null,
  call_due_at: null,
  first_call_at: null,
  missed_at: null,
  last_call_at: null,
  last_call_outcome: null,
  last_call_connected: null,
  ...extra,
});
let rows, posts, previews, staleOnce, listCount, selectionIds, partialOnce;
// Update 100: the preview's receiving check, when a test sets one.
let receiving;
// Update 062: the database's plan for the chosen agents, mocked for the two
// selected leads (Customer 2 is Ali's).
const planFor = (agentIds, applied, token = "a".repeat(32)) => {
  const turns = agentIds.length > 1;
  return {
    applied,
    stale: false,
    token,
    assigned: 1,
    reassigned: turns ? 0 : 1,
    skipped: turns ? 1 : 0,
    failed: 0,
    agents: turns
      ? [
          {
            id: ali.id,
            name: "Ali Agent",
            kept: 1,
            assigned: 0,
            reassigned: 0,
            total: 1,
          },
          {
            id: sara.id,
            name: "Sara Agent",
            kept: 0,
            assigned: 1,
            reassigned: 0,
            total: 1,
          },
        ]
      : [
          {
            id: sara.id,
            name: "Sara Agent",
            kept: 0,
            assigned: 1,
            reassigned: 1,
            total: 2,
          },
        ],
    moved_from: turns ? [] : [{ id: ali.id, name: "Ali Agent", count: 1 }],
    results: [
      {
        id: rows[0].id,
        name: "Customer 1",
        result: "assigned",
        reason: "Assigned to Sara Agent",
      },
      turns
        ? {
            id: rows[1].id,
            name: "Customer 2",
            result: "skipped",
            reason: "Already with Ali Agent",
          }
        : {
            id: rows[1].id,
            name: "Customer 2",
            result: "reassigned",
            reason: "Moved from Ali Agent to Sara Agent",
          },
    ],
  };
};
// Update 090: Never Worked's plan with numbers to take: Customer 1 is the
// one unassigned lead, Customer 2 Ali's one lead; both go to the first
// chosen agent when taken.
const quotaPlan = (body, applied, token = "c".repeat(32)) => {
  const take = (from) => body.quotas.find((q) => q.from === from)?.take ?? 0;
  const sources = [
    { id: ali.id, name: "Ali Agent", available: 1, take: take(ali.id) },
    { id: null, name: "Unassigned leads", available: 1, take: take(null) },
  ];
  const over = sources.some((x) => x.take > x.available);
  const results = over
    ? []
    : [
        ...(take(null)
          ? [
              {
                id: rows[0].id,
                name: "Customer 1",
                result: "assigned",
                agent: body.agent_ids[0],
                reason: "Assigned",
              },
            ]
          : []),
        ...(take(ali.id)
          ? [
              {
                id: rows[1].id,
                name: "Customer 2",
                result: "reassigned",
                from: ali.id,
                from_name: "Ali Agent",
                agent: body.agent_ids[0],
                reason: "Moved from Ali Agent",
              },
            ]
          : []),
      ];
  const n = (kind) => results.filter((r) => r.result === kind).length;
  return {
    applied,
    stale: false,
    token,
    never_assigned: true,
    over,
    assigned: n("assigned"),
    reassigned: n("reassigned"),
    skipped: 0,
    kept: 0,
    failed: 0,
    agents: body.agent_ids.map((id, i) => ({
      id,
      name: id === sara.id ? "Sara Agent" : "Ali Agent",
      kept: 0,
      assigned: i ? 0 : n("assigned"),
      reassigned: i ? 0 : n("reassigned"),
      total: i ? 0 : results.length,
    })),
    moved_from: [],
    sources,
    results,
  };
};
beforeEach(() => {
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  mocks.user = { ...owner };
  posts = [];
  previews = [];
  staleOnce = false;
  receiving = undefined;
  listCount = null;
  selectionIds = null;
  partialOnce = false;
  rows = [
    lead(1, { ad_name: "Gulberg flats November" }),
    lead(2, {
      assigned_agent: ali.id,
      assigned_name: "Ali Agent",
      assigned_active: true,
      last_call_at: "2026-11-09T09:00:00Z",
      last_call_outcome: "Interested",
      last_call_connected: true,
    }),
  ];
  mocks.api.mockImplementation(async (path, options = {}) => {
    if (path.startsWith("/leads/all/selection?"))
      return { ids: selectionIds || rows.map((r) => r.id) };
    if (path.startsWith("/leads/all?"))
      return {
        page: Number(new URLSearchParams(path.split("?")[1]).get("page")) || 1,
        limit: 20,
        count: listCount ?? rows.length,
        totals: { total: 41, assigned: 30, unassigned: 11 },
        data: rows,
      };
    if (path === "/users") return [owner, ali, sara];
    if (path.startsWith("/lead-imports?"))
      return {
        data: [{ id: sheet, file_name: "DHA plots", file_format: "sheets" }],
        count: 1,
      };
    if (path === "/leads/distribute/preview") {
      previews.push(options.body.agent_ids);
      return {
        ...(options.body.quotas
          ? quotaPlan(options.body, false)
          : planFor(options.body.agent_ids, false)),
        ...(receiving && { receiving }),
      };
    }
    if (options.method === "POST") {
      posts.push([path, options.body]);
      if (path === "/leads/distribute") {
        const plan = (applied, token) =>
          options.body.quotas
            ? quotaPlan(options.body, applied, token)
            : planFor(options.body.agent_ids, applied, token);
        if (staleOnce) {
          staleOnce = false;
          return { ...plan(false, "b".repeat(32)), stale: true };
        }
        if (partialOnce) {
          partialOnce = false;
          return { ...plan(true), partial: true };
        }
        return plan(true);
      }
      if (path === "/leads/assign-selected")
        return {
          assigned: 1,
          reassigned: 1,
          skipped: 0,
          failed: 0,
          results: [
            { id: rows[0].id, name: "Customer 1", result: "assigned" },
            {
              id: rows[1].id,
              name: "Customer 2",
              result: "reassigned",
              reason: "Moved from Ali Agent",
            },
          ],
        };
      return path === "/leads/assign-unassigned" &&
        options.body.lead_ids.length > 1
        ? {
            assigned: 1,
            skipped: 1,
            failed: 0,
            results: [
              { id: rows[0].id, name: "Customer 1", result: "assigned" },
              {
                id: rows[1].id,
                name: "Customer 2",
                result: "skipped",
                reason: "Already assigned to Ali Agent",
              },
            ],
          }
        : {
            assigned: 1,
            skipped: 0,
            failed: 0,
            results: [{ id: options.body.lead_ids[0], result: "assigned" }],
          };
    }
    if (/^\/leads\/[0-9a-f-]+$/.test(path))
      return rows.find((r) => path.endsWith(r.id));
    if (path.endsWith("/timeline") || path.endsWith("/inquiries")) return [];
    if (path === "/call-capabilities") return { manual: true, mock: false };
    return { data: [], count: 0 };
  });
});
function Where() {
  const location = useLocation();
  return (
    <output aria-label="Address">{location.pathname + location.search}</output>
  );
}
function open(path) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <App />
          <Where />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const listCalls = () =>
  mocks.api.mock.calls
    .map(([p]) => p)
    .filter((p) => p.startsWith("/leads/all?"));
const address = () => screen.getByLabelText("Address").textContent;

describe("administrators' All leads", () => {
  it("shows the simple table, with counts, and no HD numbers, emails or file names", async () => {
    open("/leads");
    await screen.findByText("Customer 1");
    expect(
      screen.getByRole("heading", { name: "All leads" }),
    ).toBeInTheDocument();
    const table = screen.getByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent)
        .filter((t) => t),
    ).toEqual([
      "#",
      "Customer name",
      "Phone number",
      "First call",
      "Assigned to",
      "Last contact",
      "Actions",
    ]);
    expect(table).not.toHaveTextContent(/HD-0/);
    expect(table).not.toHaveTextContent("example.com");
    expect(table).not.toHaveTextContent("DHA plots");
    const [, first, second] = within(table).getAllByRole("row");
    expect(first).toHaveTextContent("Unassigned");
    expect(
      within(first).getByRole("button", { name: "Assign Customer 1" }),
    ).toBeInTheDocument();
    expect(second).toHaveTextContent("Ali Agent");
    expect(second).toHaveTextContent("Interested");
    // Update 068: the advertisement the lead came from, when it has one.
    expect(
      within(first).getByText("Ad: Gulberg flats November"),
    ).toHaveAttribute("title", "Gulberg flats November");
    expect(second).not.toHaveTextContent("Ad:");
    expect(
      within(second).getByRole("button", { name: "Reassign Customer 2" }),
    ).toBeInTheDocument();
    expect(within(first).getByText(rows[0].phone)).toBeInTheDocument();
    const counts = screen.getByRole("group", { name: "Lead counts" });
    expect(counts).toHaveTextContent("Total 41");
    expect(counts).toHaveTextContent("Assigned 30");
    expect(counts).toHaveTextContent("Unassigned 11");
    expect(
      screen.getByText(
        "Counts of every lead in the CRM, not in Deleted leads.",
      ),
    ).toBeInTheDocument();
  });

  it("searches and filters together in the address, says the counts are filtered, and resets", async () => {
    const user = userEvent.setup();
    open("/leads");
    await screen.findByText("Customer 1");
    await user.type(screen.getByLabelText("Search leads"), "0300 1234");
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe("/leads/all?search=0300+1234&page=1"),
    );
    // Update 082: agents are chosen in their own filter.
    await user.click(screen.getByRole("button", { name: /Filter by agent/ }));
    await user.click(screen.getByRole("checkbox", { name: "Ali Agent" }));
    await user.keyboard("{Escape}");
    await user.selectOptions(
      screen.getByLabelText("Filter by first call"),
      "missed",
    );
    await user.selectOptions(screen.getByLabelText("Filter by source"), "Meta");
    await user.selectOptions(
      await screen.findByLabelText("Filter by lead file"),
      sheet,
    );
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe(
        `/leads/all?search=0300+1234&agent=${ali.id}&call=missed&source=Meta&import_id=${sheet}&page=1`,
      ),
    );
    expect(address()).toContain(`agent=${ali.id}`);
    expect(
      screen.getByText("Counts of the leads matching your search and filters."),
    ).toBeInTheDocument();
    const chips = screen.getByRole("group", { name: "Active filters" });
    for (const chip of [
      "Search: 0300 1234",
      "Assigned to Ali Agent",
      "First call: Missed first call",
      "Source: Meta",
      "File: DHA plots",
    ])
      expect(
        within(chips).getByRole("button", { name: `Remove filter ${chip}` }),
      ).toBeInTheDocument();
    // The counts choose assignment.
    await user.click(
      within(screen.getByRole("group", { name: "Lead counts" })).getByRole(
        "button",
        { name: /Unassigned/ },
      ),
    );
    await waitFor(() =>
      expect(listCalls().at(-1)).toContain("assignment=unassigned"),
    );
    expect(listCalls().at(-1)).not.toContain("agent=");
    await user.click(
      within(chips).getByRole("button", { name: "Reset filters" }),
    );
    await waitFor(() => expect(listCalls().at(-1)).toBe("/leads/all?page=1"));
    expect(screen.getByLabelText("Search leads")).toHaveValue("");
  });

  it("filters by temperature, first call and the latest call's outcome, in place of status and lost reason (update 058)", async () => {
    const user = userEvent.setup();
    open("/leads");
    await screen.findByText("Customer 1");
    // Search, assignment, temperature, first call, call outcome; source and
    // lead file stay.
    const toolbar = screen.getByLabelText("Search leads").closest(".toolbar");
    expect(
      within(toolbar)
        .getAllByRole("combobox")
        .map((c) => c.getAttribute("aria-label")),
    ).toEqual([
      "Filter by assignment",
      "Filter by temperature",
      "Filter by first call",
      "Filter by call outcome",
      "Filter by source",
      "Filter by lead file",
      // Update 065.
      "Filter by country",
    ]);
    expect(screen.queryByLabelText("Filter by status")).toBeNull();
    expect(screen.queryByLabelText("Filter by lost reason")).toBeNull();
    const options = (label) =>
      within(screen.getByLabelText(label))
        .getAllByRole("option")
        .map((o) => o.textContent);
    // Update 063: Missed first call (no call yet in this assignment) and
    // Not connected (no answered call in it).
    expect(options("Filter by first call")).toEqual([
      "Any first-call state",
      "New",
      "Missed first call",
      "Not connected (overdue)",
      // Update 082.
      "Never called",
    ]);
    expect(options("Filter by call outcome")).toEqual([
      "All call outcomes",
      ...callOutcomes,
    ]);
    expect(options("Filter by call outcome")).toContain("Number off");
    expect(options("Filter by temperature")).toEqual([
      "All temperatures",
      "🔥 Hot",
      "🌤️ Warm",
      "❄️ Cold",
      "Not recorded yet",
    ]);
    // The first-call values are as before; only their names changed.
    await user.selectOptions(
      screen.getByLabelText("Filter by first call"),
      "New",
    );
    await user.selectOptions(
      screen.getByLabelText("Filter by call outcome"),
      "Number off",
    );
    await user.selectOptions(
      screen.getByLabelText("Filter by temperature"),
      "hot",
    );
    await user.selectOptions(
      screen.getByLabelText("Filter by assignment"),
      "unassigned",
    );
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe(
        "/leads/all?assignment=unassigned&temperature=hot&call=uncalled&outcome=Number+off&page=1",
      ),
    );
    const chips = screen.getByRole("group", { name: "Active filters" });
    for (const chip of [
      "Unassigned",
      "Temperature: 🔥 Hot",
      "First call: New",
      "Latest call: Number off",
    ])
      expect(
        within(chips).getByRole("button", { name: `Remove filter ${chip}` }),
      ).toBeInTheDocument();
    expect(
      screen.getByText("Counts of the leads matching your search and filters."),
    ).toBeInTheDocument();
    // Select all matching uses the same filters.
    await user.click(
      screen.getByRole("button", { name: "Select all 2 matching leads" }),
    );
    expect(
      mocks.api.mock.calls.some(
        ([p]) =>
          p ===
          "/leads/all/selection?assignment=unassigned&temperature=hot&call=uncalled&outcome=Number+off",
      ),
    ).toBe(true);
    await user.click(
      within(chips).getByRole("button", {
        name: "Remove filter Latest call: Number off",
      }),
    );
    await waitFor(() => expect(listCalls().at(-1)).not.toContain("outcome="));
    expect(screen.getByLabelText("Filter by call outcome")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => expect(listCalls().at(-1)).toBe("/leads/all?page=1"));
    for (const label of [
      "Filter by temperature",
      "Filter by first call",
      "Filter by call outcome",
      "Filter by assignment",
    ])
      expect(screen.getByLabelText(label)).toHaveValue("");
  });

  it("filters by the days leads were added, with Select all, and ignores a date in the address that is not one (update 108)", async () => {
    const user = userEvent.setup();
    open("/leads?from=2026-12-16&to=2026-12-18&page=2");
    const chip = await screen.findByRole("button", {
      name: "Remove filter Added: 16 Dec 2026 to 18 Dec 2026",
    });
    expect(listCalls().at(-1)).toContain("from=2026-12-16&to=2026-12-18");
    expect(screen.getByLabelText("Date added, first day")).toHaveValue(
      "2026-12-16",
    );
    await user.click(
      await screen.findByRole("checkbox", { name: /Customer 1$/ }),
    );
    await user.click(screen.getByRole("button", { name: /^Select all/ }));
    await waitFor(() =>
      expect(
        mocks.api.mock.calls
          .map(([p]) => p)
          .filter((p) => p.startsWith("/leads/all/selection?"))
          .at(-1),
      ).toContain("from=2026-12-16&to=2026-12-18"),
    );
    await user.click(chip);
    await waitFor(() => expect(listCalls().at(-1)).not.toContain("from="));
    expect(address()).not.toContain("to=");
  });

  it("shows every lead when the address has no real date (update 108)", async () => {
    open("/leads?from=2026-02-31&to=soon");
    await screen.findByText("Customer 1");
    expect(listCalls().at(-1)).not.toContain("from=");
    expect(screen.queryByText(/Added:/)).toBe(null);
  });

  it("returns from a lead to the same search, filters and page", async () => {
    const user = userEvent.setup();
    open(`/leads?q=Customer&source=Meta&page=2`);
    await user.click(await screen.findByRole("link", { name: /Customer 2/ }));
    await user.click(
      await screen.findByRole("link", { name: "← Back to leads" }),
    );
    await waitFor(() =>
      expect(address()).toBe("/leads?q=Customer&source=Meta&page=2"),
    );
    await screen.findByText("Customer 1");
    expect(listCalls().at(-1)).toBe(
      "/leads/all?search=Customer&source=Meta&page=2",
    );
  });

  it("assigns one lead without taking it from an agent, and reassigns only after confirming", async () => {
    const user = userEvent.setup();
    open("/leads");
    await user.click(
      await screen.findByRole("button", { name: "Assign Customer 1" }),
    );
    let dialog = await screen.findByRole("dialog", {
      name: "Assign Customer 1",
    });
    await user.selectOptions(
      within(dialog).getByLabelText("Assign to"),
      sara.id,
    );
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    await waitFor(() =>
      expect(posts.at(-1)).toEqual([
        "/leads/assign-unassigned",
        { lead_ids: [rows[0].id], mode: "agent", agent_id: sara.id },
      ]),
    );
    await user.click(
      screen.getByRole("button", { name: "Reassign Customer 2" }),
    );
    dialog = await screen.findByRole("dialog", { name: "Reassign Customer 2" });
    expect(dialog).toHaveTextContent("Customer 2 is assigned to Ali Agent.");
    // Update 067: the new agent starts fresh; Ali's commitments are cancelled.
    expect(dialog).toHaveTextContent(
      "The new agent starts fresh, without Ali Agent's comments or results, and Ali Agent's pending follow-ups and scheduled visits on it are cancelled.",
    );
    // The current agent is not offered.
    expect(
      within(within(dialog).getByLabelText("Move to")).queryByRole("option", {
        name: "Ali Agent",
      }),
    ).toBeNull();
    await user.selectOptions(within(dialog).getByLabelText("Move to"), sara.id);
    await user.click(within(dialog).getByRole("button", { name: "Reassign" }));
    await waitFor(() =>
      expect(posts.at(-1)).toEqual([
        "/leads/assign-bulk",
        { lead_ids: [rows[1].id], mode: "agent", agent_id: sara.id },
      ]),
    );
  });

  const assignToAgents = async (user, query) => {
    open("/leads?" + query);
    await user.click(
      await screen.findByRole("button", {
        name: "Select all 2 matching leads",
      }),
    );
    const bar = await screen.findByRole("toolbar", {
      name: "Selected lead actions",
    });
    expect(bar).toHaveTextContent("2 leads selected");
    await user.click(
      within(bar).getByRole("button", { name: "Assign to agents" }),
    );
    return screen.findByRole("dialog", { name: "Assign the selected leads" });
  };
  it("moves the selected leads to one agent, whoever has them, after a preview, and reports each one (updates 060 and 062)", async () => {
    const user = userEvent.setup();
    const dialog = await assignToAgents(user, "assignment=assigned");
    expect(dialog).toHaveTextContent(
      "2 leads selected. Leads that another agent has move too",
    );
    expect(dialog).toHaveTextContent(
      "The earlier agent's pending follow-ups and scheduled visits on those leads are cancelled.",
    );
    expect(
      within(dialog).getByRole("radio", { name: "One agent" }),
    ).toBeChecked();
    expect(
      within(dialog).getByRole("button", { name: "Assign" }),
    ).toBeDisabled();
    // Active agents only; the owner (an administrator) is not offered.
    const choices = within(dialog).getByRole("group", {
      name: "Active agents",
    });
    expect(
      within(choices)
        .getAllByRole("radio")
        .map((r) => r.closest("label").textContent),
    ).toEqual(["Ali Agent ", "Sara Agent "]);
    await user.click(
      within(choices).getByRole("radio", { name: /Sara Agent/ }),
    );
    expect(
      await within(dialog).findByText(
        "Plan: 1 lead assigned · 1 lead reassigned · 0 leads not changed · 0 leads failed",
      ),
    ).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Preview, worked out just now.");
    expect(
      within(dialog).getByRole("row", { name: /Sara Agent/ }),
    ).toHaveTextContent("Sara Agent0112");
    expect(dialog).toHaveTextContent("Moved from: Ali Agent (1)");
    expect(previews).toEqual([[sara.id]]);
    expect(posts).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    const report = await screen.findByRole("dialog", {
      name: "Assignment results",
    });
    expect(posts).toEqual([
      [
        "/leads/distribute",
        {
          lead_ids: rows.map((r) => r.id),
          agent_ids: [sara.id],
          token: "a".repeat(32),
        },
      ],
    ]);
    expect(report).toHaveTextContent(
      "1 lead assigned · 1 lead reassigned · 0 leads not changed · 0 leads failed",
    );
    expect(report).not.toHaveTextContent("Plan:");
    const moved = within(report).getByRole("row", { name: /Customer 2/ });
    expect(moved).toHaveTextContent("Reassigned");
    expect(moved).toHaveTextContent("Moved from Ali Agent to Sara Agent");
    expect(
      mocks.api.mock.calls.some(([p]) =>
        p.startsWith("/leads/all/selection?assignment=assigned"),
      ),
    ).toBe(true);
  });

  it("with the receiving limits on, the plan names a chosen agent who cannot take their share, and why, and Assign stays off (update 100)", async () => {
    const user = userEvent.setup();
    receiving = {
      protection: true,
      caps: { uncalled_cap: 150, open_cap: 300, daily_cap: 50 },
      refused: [
        {
          agent_id: sara.id,
          name: "Sara Agent",
          count: 2,
          room: 0,
          reasons: ["leave", "uncalled_cap"],
          uncalled: 162,
        },
      ],
    };
    const dialog = await assignToAgents(user, "assignment=assigned");
    await user.click(
      within(
        within(dialog).getByRole("group", { name: "Active agents" }),
      ).getByRole("radio", { name: /Sara Agent/ }),
    );
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(
      "The receiving limits are on, and these agents cannot take their share now:",
    );
    expect(alert).toHaveTextContent(
      "Sara Agent cannot receive leads now: on approved leave; 162 leads not called yet (limit 150).",
    );
    expect(alert).toHaveTextContent("Choose other agents or fewer leads.");
    expect(
      within(dialog).getByRole("button", { name: "Assign" }),
    ).toBeDisabled();
    // Room for fewer than the plan gives: how many, not why.
    receiving = {
      ...receiving,
      refused: [
        { agent_id: ali.id, name: "Ali Agent", count: 2, room: 1, reasons: [] },
      ],
    };
    await user.click(
      within(
        within(dialog).getByRole("group", { name: "Active agents" }),
      ).getByRole("radio", { name: /Ali Agent/ }),
    );
    expect(
      await within(dialog).findByText(
        "Ali Agent can take 1 more lead now, not 2.",
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Assign" }),
    ).toBeDisabled();
    expect(posts).toEqual([]);
  });

  it("shares the selected leads among chosen agents in turn, and shows the new plan when something changed first (update 062)", async () => {
    const user = userEvent.setup();
    staleOnce = true;
    const dialog = await assignToAgents(user, "");
    await user.click(
      within(dialog).getByRole("radio", {
        name: "Share among agents in turn (round-robin)",
      }),
    );
    const choices = within(dialog).getByRole("group", {
      name: "Active agents",
    });
    // Search narrows the list; choices made stay chosen.
    await user.type(
      within(dialog).getByRole("searchbox", { name: "Search agents" }),
      "sar",
    );
    expect(within(choices).getAllByRole("checkbox")).toHaveLength(1);
    await user.click(
      within(choices).getByRole("checkbox", { name: /Sara Agent/ }),
    );
    await user.clear(
      within(dialog).getByRole("searchbox", { name: "Search agents" }),
    );
    await user.click(
      within(choices).getByRole("checkbox", { name: /Ali Agent/ }),
    );
    expect(dialog).toHaveTextContent("2 agents chosen.");
    expect(
      await within(dialog).findByText(
        "Plan: 1 lead assigned · 0 leads reassigned · 1 lead not changed · 0 leads failed",
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("row", { name: /Ali Agent/ }),
    ).toHaveTextContent("Ali Agent1001");
    expect(previews.at(-1)).toEqual([sara.id, ali.id]);
    // Someone changed the leads after the preview: nothing moved.
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    expect(
      await within(dialog).findByText(
        /The leads or agents changed after the preview, so nothing was assigned/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Assignment results" }),
    ).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    await screen.findByRole("dialog", { name: "Assignment results" });
    expect(
      posts.map(([path, body]) => [path, body.agent_ids, body.token]),
    ).toEqual([
      ["/leads/distribute", [sara.id, ali.id], "a".repeat(32)],
      ["/leads/distribute", [sara.id, ali.id], "b".repeat(32)],
    ]);
  });

  it("round-robins only the selected leads that have no agent, as before", async () => {
    const user = userEvent.setup();
    open("/leads?assignment=unassigned");
    await user.click(
      await screen.findByRole("button", {
        name: "Select all 2 matching leads",
      }),
    );
    const bar = await screen.findByRole("toolbar", {
      name: "Selected lead actions",
    });
    await user.click(
      within(bar).getByRole("button", { name: "Round-robin unassigned" }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: "Assign the selected leads",
    });
    expect(confirm).toHaveTextContent(
      "Leads that already have an agent stay with that agent",
    );
    await user.click(within(confirm).getByRole("button", { name: "Assign" }));
    const report = await screen.findByRole("dialog", {
      name: "Assignment results",
    });
    expect(posts).toEqual([
      [
        "/leads/assign-unassigned",
        { lead_ids: rows.map((r) => r.id), mode: "round_robin" },
      ],
    ]);
    expect(report).toHaveTextContent(
      "1 lead assigned · 1 lead not changed · 0 leads failed",
    );
    expect(report).toHaveTextContent("Already assigned to Ali Agent");
  });

  it("says when nothing matches", async () => {
    rows = [];
    open("/leads?q=nobody");
    expect(
      await screen.findByText(
        "No leads match your search or filters. Reset filters to see every lead.",
      ),
    ).toBeInTheDocument();
  });
});

// Update 082: the agent filter takes one agent, several or all of them, and
// Never called is a first-call state; Assign to agents from that list keeps
// with their agent the leads called since.
describe("All leads: several agents and Never called (update 082)", () => {
  it("chooses agents with a search, Select all and Clear all, in the address, starting again from page 1", async () => {
    const user = userEvent.setup();
    open("/leads?page=2");
    await screen.findByText("Customer 1");
    await user.click(
      screen.getByRole("button", { name: "Filter by agent: Any agent" }),
    );
    const agents = screen.getByRole("group", { name: "Agents" });
    // Agents only: the owner is an administrator.
    expect(
      within(agents)
        .getAllByRole("checkbox")
        .map((c) => c.closest("label").textContent),
    ).toEqual(["Ali Agent", "Sara Agent"]);
    await user.type(
      screen.getByRole("searchbox", { name: "Search agents" }),
      "sar",
    );
    expect(within(agents).getAllByRole("checkbox")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe(`/leads/all?agent=${sara.id}&page=1`),
    );
    await user.clear(screen.getByRole("searchbox", { name: "Search agents" }));
    await user.click(
      within(agents).getByRole("checkbox", { name: "Ali Agent" }),
    );
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe(
        `/leads/all?agent=${ali.id}%2C${sara.id}&page=1`,
      ),
    );
    expect(address()).not.toContain("page=");
    expect(
      screen.getByRole("button", { name: "Filter by agent: All agents (2)" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Filter by assignment")).toHaveValue(
      "assigned",
    );
    const chips = screen.getByRole("group", { name: "Active filters" });
    expect(
      within(chips).getByRole("button", {
        name: "Remove filter Assigned to Ali Agent, Sara Agent",
      }),
    ).toBeInTheDocument();
    await user.click(
      within(agents).getByRole("checkbox", { name: "Sara Agent" }),
    );
    expect(
      await screen.findByRole("button", { name: "Filter by agent: Ali Agent" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(listCalls().at(-1)).toBe("/leads/all?page=1"));
    // Unassigned leads have no agent.
    await user.click(
      within(agents).getByRole("checkbox", { name: "Ali Agent" }),
    );
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "Agents" })).toBeNull();
    await user.selectOptions(
      screen.getByLabelText("Filter by assignment"),
      "unassigned",
    );
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe(
        "/leads/all?assignment=unassigned&page=1",
      ),
    );
  });

  it("filters by Never called, and Assign to agents keeps the leads called since with their agent", async () => {
    const user = userEvent.setup();
    const base = mocks.api.getMockImplementation();
    const plan = (applied) => ({
      ...planFor([sara.id], applied),
      reassigned: 0,
      kept: 1,
      results: [
        {
          id: rows[0].id,
          name: "Customer 1",
          result: "assigned",
          agent: sara.id,
        },
        {
          id: rows[1].id,
          name: "Customer 2",
          result: "kept",
          reason: "Called meanwhile: stays with Ali Agent",
        },
      ],
    });
    mocks.api.mockImplementation(async (path, options = {}) =>
      path === "/leads/distribute/preview"
        ? plan(false)
        : path === "/leads/distribute"
          ? plan(true)
          : base(path, options),
    );
    open(`/leads?agent=${ali.id},${sara.id}&call=never_called`);
    await screen.findByText("Customer 1");
    expect(listCalls().at(-1)).toBe(
      `/leads/all?agent=${ali.id}%2C${sara.id}&call=never_called&page=1`,
    );
    expect(screen.getByLabelText("Filter by first call")).toHaveValue(
      "never_called",
    );
    expect(
      within(screen.getByRole("group", { name: "Active filters" })).getByRole(
        "button",
        { name: "Remove filter First call: Never called" },
      ),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Select all 2 matching leads" }),
    );
    await user.click(screen.getByRole("button", { name: "Assign to agents" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Assign the selected leads",
    });
    await user.click(within(dialog).getByRole("radio", { name: /Sara Agent/ }));
    expect(
      await within(dialog).findByText(/1 lead kept \(called since\)/),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("row", { name: /Customer 2/ }),
    ).toHaveTextContent("Called meanwhile: stays with Ali Agent");
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    const report = await screen.findByRole("dialog", {
      name: "Assignment results",
    });
    expect(
      within(report).getByRole("row", { name: /Customer 2/ }),
    ).toHaveTextContent("Kept with agent");
    const sent = mocks.api.mock.calls
      .filter(([p]) => p.startsWith("/leads/distribute"))
      .map(([p, o]) => [p, o.body]);
    expect(sent).toEqual([
      [
        "/leads/distribute/preview",
        {
          lead_ids: rows.map((r) => r.id),
          agent_ids: [sara.id],
          never_called: true,
        },
      ],
      [
        "/leads/distribute",
        {
          lead_ids: rows.map((r) => r.id),
          agent_ids: [sara.id],
          token: "a".repeat(32),
          never_called: true,
        },
      ],
    ]);
  });

  it("Reassign on one lead from a Never called list goes through the same checks, and stops when the lead was called", async () => {
    const user = userEvent.setup();
    const base = mocks.api.getMockImplementation();
    let called = false;
    const plan = (applied) => ({
      ...planFor([sara.id], applied),
      results: [
        called
          ? {
              id: rows[1].id,
              name: "Customer 2",
              result: "kept",
              reason: "Called meanwhile: stays with Ali Agent",
            }
          : {
              id: rows[1].id,
              name: "Customer 2",
              result: "reassigned",
              from: ali.id,
              from_name: "Ali Agent",
              agent: sara.id,
            },
      ],
      reassigned: called ? 0 : 1,
    });
    mocks.api.mockImplementation(async (path, options = {}) =>
      path === "/leads/distribute/preview"
        ? plan(false)
        : path === "/leads/distribute"
          ? plan(true)
          : base(path, options),
    );
    open("/leads?call=never_called");
    await user.click(
      await screen.findByRole("button", { name: "Reassign Customer 2" }),
    );
    let dialog = await screen.findByRole("dialog", {
      name: "Reassign Customer 2",
    });
    await user.selectOptions(within(dialog).getByLabelText("Move to"), sara.id);
    await user.click(within(dialog).getByRole("button", { name: "Reassign" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Reassign Customer 2" }),
      ).toBeNull(),
    );
    const sent = () =>
      mocks.api.mock.calls
        .filter(([p]) => p.startsWith("/leads/"))
        .filter(([p]) => /distribute|assign-bulk/.test(p))
        .map(([p, o]) => [p, o.body]);
    const body = {
      lead_ids: [rows[1].id],
      agent_ids: [sara.id],
      never_called: true,
    };
    expect(sent()).toEqual([
      ["/leads/distribute/preview", body],
      ["/leads/distribute", { ...body, token: "a".repeat(32) }],
    ]);
    called = true;
    await user.click(
      screen.getByRole("button", { name: "Reassign Customer 2" }),
    );
    dialog = await screen.findByRole("dialog", { name: "Reassign Customer 2" });
    await user.selectOptions(within(dialog).getByLabelText("Move to"), sara.id);
    await user.click(within(dialog).getByRole("button", { name: "Reassign" }));
    expect(
      await within(dialog).findByText("Called meanwhile: stays with Ali Agent"),
    ).toBeInTheDocument();
    expect(sent().at(-1)[0]).toBe("/leads/distribute/preview");
  });
});

describe("Never Worked page (update 084, named Never assigned until update 090)", () => {
  it("is in the Leads menu with only search, agent and call outcome filters, and asks for leads never assigned to the chosen agents, by the outcomes chosen (update 088)", async () => {
    const user = userEvent.setup();
    rows[1] = { ...rows[1], agents_used: 3 };
    open("/leads/never-assigned?page=2");
    expect(
      await screen.findByRole("heading", { name: "Never Worked" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Never Worked" })).toHaveAttribute(
      "href",
      "/leads/never-assigned",
    );
    // The breadcrumb names the page too; its address is unchanged.
    expect(
      within(screen.getByRole("navigation", { name: "Breadcrumb" })).getByText(
        "Never Worked",
      ),
    ).toHaveAttribute("aria-current", "page");
    expect(screen.queryByText("Never assigned")).toBeNull();
    await screen.findByText("Customer 1");
    for (const name of [
      "Filter by assignment",
      "Filter by temperature",
      "Filter by first call",
      "Filter by source",
      "Filter by lead file",
    ])
      expect(screen.queryByLabelText(name)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Lead Usage/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Total/ })).toBeNull();
    expect(screen.getByText("Total")).toBeInTheDocument();
    // Update 088: the page's rule goes with every request.
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe("/leads/all?reassignable=true&page=2"),
    );
    expect(screen.queryByLabelText("Filter by call outcome")).toBeNull();
    await user.click(
      screen.getByRole("checkbox", { name: "Select Customer 1" }),
    );
    expect(await screen.findByText("1 lead selected")).toBeInTheDocument();
    // Call outcomes as checkboxes: only those an agent is not working on.
    await user.click(
      screen.getByRole("button", {
        name: "Filter by call outcome: Any call outcome",
      }),
    );
    const outcomes = screen.getByRole("group", { name: "Call outcomes" });
    expect(
      within(outcomes)
        .getAllByRole("checkbox")
        .map((box) => box.parentElement.textContent),
    ).toEqual([
      "No answer",
      "Busy",
      "Wrong number",
      "Number off",
      "Not interested",
    ]);
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe(
        "/leads/all?" +
          new URLSearchParams({
            outcomes: "No answer,Busy,Wrong number,Number off,Not interested",
            reassignable: "true",
            page: 1,
          }),
      ),
    );
    // A changed filter: page 1, nothing selected.
    expect(screen.queryByText("1 lead selected")).toBeNull();
    expect(
      screen.getByRole("button", {
        name: "Filter by call outcome: 5 call outcomes",
      }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe("/leads/all?reassignable=true&page=1"),
    );
    await user.click(within(outcomes).getByRole("checkbox", { name: "Busy" }));
    await user.click(
      within(outcomes).getByRole("checkbox", { name: "No answer" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Filter by agent: Any agent" }),
    );
    await user.click(screen.getByRole("checkbox", { name: "Ali Agent" }));
    await user.click(screen.getByRole("checkbox", { name: "Sara Agent" }));
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe(
        "/leads/all?" +
          new URLSearchParams({
            never_assigned: `${ali.id},${sara.id}`,
            outcomes: "No answer,Busy",
            reassignable: "true",
            page: 1,
          }),
      ),
    );
    expect(
      screen.getByRole("button", {
        name: "Filter by call outcome: No answer, Busy",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Latest call: No answer, Busy"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Never assigned to Ali Agent, Sara Agent"),
    ).toBeInTheDocument();
    // Reset filters clears the outcomes too.
    await user.click(screen.getByRole("button", { name: /^Reset/ }));
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe("/leads/all?reassignable=true&page=1"),
    );
    expect(listCalls().some((p) => /[?&]agent=/.test(p))).toBe(false);
    // Lead Usage shows as in All leads.
    expect(
      screen.getByRole("button", {
        name: "Used 3 times: open the agent history of Customer 2",
      }),
    ).toBeInTheDocument();
  });

  it("Assign to agents keeps the filter and the receivers apart and sends the Never assigned check; no round-robin over every agent", async () => {
    const user = userEvent.setup();
    open(`/leads/never-assigned?agent=${ali.id}`);
    await user.click(
      await screen.findByRole("button", {
        name: "Select all 2 matching leads",
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Round-robin unassigned" }),
    ).toBeNull();
    await user.click(screen.getByRole("button", { name: "Assign to agents" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Assign the selected leads",
    });
    expect(
      within(dialog).getByText(
        /Page filter: leads never assigned to Ali Agent/,
      ),
    ).toBeInTheDocument();
    // Nothing is chosen until asked.
    expect(within(dialog).getByText("Choose the agent.")).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole("button", {
        name: "Choose the filtered agents",
      }),
    );
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith(
        "/leads/distribute/preview",
        expect.objectContaining({
          body: {
            lead_ids: rows.map((r) => r.id),
            agent_ids: [ali.id],
            never_assigned: true,
            quotas: [],
          },
        }),
      ),
    );
    // Update 090: nothing moves until a number is entered.
    expect(
      await within(dialog).findByRole("button", { name: "Nothing to move" }),
    ).toBeDisabled();
    await user.type(
      within(dialog).getByLabelText("Leads to take from Unassigned leads"),
      "1",
    );
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Assign" }),
      ).toBeEnabled(),
    );
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    await waitFor(() =>
      expect(posts.at(-1)).toEqual([
        "/leads/distribute",
        {
          lead_ids: rows.map((r) => r.id),
          agent_ids: [ali.id],
          token: "c".repeat(32),
          never_assigned: true,
          quotas: [{ from: null, take: 1 }],
        },
      ]),
    );
  });

  it("Assign on one lead offers only agents it never had and goes through the same checks", async () => {
    const user = userEvent.setup();
    rows[0] = { ...rows[0], agents_had: [sara.id] };
    open("/leads/never-assigned");
    await user.click(
      await screen.findByRole("button", { name: "Assign Customer 1" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Assign Customer 1",
    });
    expect(
      within(dialog).getByRole("option", {
        name: "Sara Agent (had this lead)",
      }),
    ).toBeDisabled();
    expect(
      within(dialog).queryByRole("button", { name: "Round-robin" }),
    ).toBeNull();
    await user.selectOptions(
      within(dialog).getByLabelText("Assign to"),
      ali.id,
    );
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Assign Customer 1" }),
      ).toBeNull(),
    );
    const body = {
      lead_ids: [rows[0].id],
      agent_ids: [ali.id],
      never_assigned: true,
    };
    expect(
      mocks.api.mock.calls
        .filter(([p]) => /distribute|assign-/.test(p))
        .map(([p, o]) => [p, o.body]),
    ).toEqual([
      ["/leads/distribute/preview", body],
      ["/leads/distribute", { ...body, token: "a".repeat(32) }],
    ]);
  });

  it("Select all takes any number of leads (update 087); Assign to agents and Delete take them all", async () => {
    const user = userEvent.setup();
    // Any agent, more leads than the old limits: Select all is there.
    listCount = 2001;
    const first = open("/leads/never-assigned");
    expect(
      await screen.findByRole("button", {
        name: "Select all 2,001 matching leads",
      }),
    ).toBeInTheDocument();
    first.unmount();
    listCount = 800;
    selectionIds = Array.from(
      { length: 800 },
      (_, i) => `57200000-0000-4000-8001-${String(i).padStart(12, "0")}`,
    );
    partialOnce = true;
    open(`/leads/never-assigned?agent=${ali.id}`);
    // No number box until leads are selected.
    await screen.findByRole("button", {
      name: "Select all 800 matching leads",
    });
    expect(screen.queryByLabelText("Number of leads to select")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Choose how many/ }),
    ).toBeNull();
    await user.click(
      screen.getByRole("button", { name: "Select all 800 matching leads" }),
    );
    expect(await screen.findByText("800 leads selected")).toBeInTheDocument();
    expect(screen.getByText("All matching")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Assign to agents" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Assign the selected leads",
    });
    expect(within(dialog).getByText(/^800 leads selected/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("radio", { name: /Sara Agent/ }));
    await user.type(
      await within(dialog).findByLabelText("Leads to take from Ali Agent"),
      "1",
    );
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Assign" }),
      ).toBeEnabled(),
    );
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    await waitFor(() =>
      expect(posts.at(-1)).toEqual([
        "/leads/distribute",
        {
          lead_ids: selectionIds,
          agent_ids: [sara.id],
          token: "c".repeat(32),
          never_assigned: true,
          quotas: [{ from: ali.id, take: 1 }],
        },
      ]),
    );
    // A part that changed while assigning comes back as not assigned.
    const results = await screen.findByRole("dialog", {
      name: "Assignment results",
    });
    expect(
      within(results).getByText(/^Not every lead was assigned/),
    ).toBeInTheDocument();
  });

  it("Choose how many: once leads are selected, a quick pick or a number keeps the first leads, from #1 down (update 087)", async () => {
    const user = userEvent.setup();
    listCount = 1430;
    open("/leads");
    await user.click(
      await screen.findByRole("button", {
        name: "Select all 1,430 matching leads",
      }),
    );
    // The mock returns this page's two leads as every matching lead.
    expect(await screen.findByText("2 leads selected")).toBeInTheDocument();
    expect(screen.getByText("All matching")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Choose how many" }));
    const panel = screen.getByRole("group", { name: "Choose how many leads" });
    expect(
      within(panel)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["50", "100", "250", "500", "1,000", "All 1,430", "Select"]);
    expect(
      within(panel).getByRole("button", { name: "All 1,430" }),
    ).toHaveAttribute("aria-pressed", "true");
    // A quick pick.
    selectionIds = Array.from(
      { length: 250 },
      (_, i) => `57200000-0000-4000-8002-${String(i).padStart(12, "0")}`,
    );
    await user.click(within(panel).getByRole("button", { name: "250" }));
    expect(await screen.findByText("250 leads selected")).toBeInTheDocument();
    expect(screen.getByText("#1–#250")).toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "Choose how many leads" }),
    ).toBeNull();
    // A number typed: out of range first, then 1,200.
    await user.click(screen.getByRole("button", { name: "Choose how many" }));
    const box = screen.getByLabelText("Number of leads to select");
    await user.type(box, "1500");
    await user.click(screen.getByRole("button", { name: "Select" }));
    expect(
      await screen.findByText("Type a number from 1 to 1,430."),
    ).toBeInTheDocument();
    // #1 and #2 are this page's leads.
    selectionIds = [
      rows[0].id,
      rows[1].id,
      ...Array.from(
        { length: 1198 },
        (_, i) => `57200000-0000-4000-8003-${String(i).padStart(12, "0")}`,
      ),
    ];
    await user.clear(box);
    await user.type(box, "1200");
    await user.click(screen.getByRole("button", { name: "Select" }));
    expect(await screen.findByText("1,200 leads selected")).toBeInTheDocument();
    expect(screen.getByText("#1–#1,200")).toBeInTheDocument();
    expect(
      mocks.api.mock.calls
        .map(([p]) => p)
        .filter((p) => p.startsWith("/leads/all/selection?")),
    ).toEqual([
      "/leads/all/selection?",
      "/leads/all/selection?first=250",
      "/leads/all/selection?first=1200",
    ]);
    // Unticking a lead: no longer the first 1,200.
    await user.click(
      screen.getByRole("checkbox", { name: "Select Customer 2" }),
    );
    expect(await screen.findByText("1,199 leads selected")).toBeInTheDocument();
    expect(screen.queryByText("#1–#1,200")).toBeNull();
  });

  it("Assigned but Never Called (update 090): the agent filter chooses the current agents, and one lead or many move only through its checks", async () => {
    const user = userEvent.setup();
    open("/leads/never-assigned");
    await screen.findByText("Customer 1");
    const category = screen.getByLabelText("Lead category");
    expect([...category.options].map((o) => o.textContent)).toEqual([
      "Never Assigned to Selected Agent",
      "Assigned but Never Called",
    ]);
    await user.click(
      screen.getByRole("checkbox", { name: "Select Customer 1" }),
    );
    expect(await screen.findByText("1 lead selected")).toBeInTheDocument();
    await user.selectOptions(category, "uncalled");
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe(
        "/leads/all?agent_uncalled=true&reassignable=true&page=1",
      ),
    );
    // A changed filter: nothing selected.
    expect(screen.queryByText("1 lead selected")).toBeNull();
    await user.click(
      screen.getByRole("button", {
        name: "Filter by current agent: Any current agent",
      }),
    );
    await user.click(screen.getByRole("checkbox", { name: "Ali Agent" }));
    await waitFor(() =>
      expect(listCalls().at(-1)).toBe(
        "/leads/all?" +
          new URLSearchParams({
            agent: ali.id,
            agent_uncalled: "true",
            reassignable: "true",
            page: 1,
          }),
      ),
    );
    expect(screen.getByText("Current agent: Ali Agent")).toBeInTheDocument();
    expect(address()).toContain("category=uncalled");
    // One lead goes through the same checks.
    await user.click(screen.getByRole("button", { name: "Assign Customer 1" }));
    const one = await screen.findByRole("dialog", {
      name: "Assign Customer 1",
    });
    await user.selectOptions(within(one).getByLabelText("Assign to"), sara.id);
    await user.click(within(one).getByRole("button", { name: "Assign" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Assign Customer 1" }),
      ).toBeNull(),
    );
    const body = {
      lead_ids: [rows[0].id],
      agent_ids: [sara.id],
      never_assigned: true,
      uncalled: true,
    };
    expect(
      mocks.api.mock.calls
        .filter(([p]) => /distribute/.test(p))
        .map(([p, o]) => [p, o.body]),
    ).toEqual([
      ["/leads/distribute/preview", body],
      ["/leads/distribute", { ...body, token: "a".repeat(32) }],
    ]);
    // Many: the filter's agents are the current agents, never offered as
    // receivers here.
    await user.click(
      await screen.findByRole("button", {
        name: "Select all 2 matching leads",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Assign to agents" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Assign the selected leads",
    });
    expect(
      within(dialog).getByText(
        /Page filter: leads not called by Ali Agent \(their current agent\) since receiving them/,
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", {
        name: "Choose the filtered agents",
      }),
    ).toBeNull();
    await user.click(within(dialog).getByRole("radio", { name: /Sara Agent/ }));
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith(
        "/leads/distribute/preview",
        expect.objectContaining({
          body: {
            lead_ids: rows.map((r) => r.id),
            agent_ids: [sara.id],
            never_assigned: true,
            uncalled: true,
            quotas: [],
          },
        }),
      ),
    );
  });

  it("Take (update 090): how many leads from each current agent, checked as typed; only the previewed plan is confirmed, and a changed one comes back first", async () => {
    const user = userEvent.setup();
    staleOnce = true;
    open("/leads/never-assigned");
    await user.click(
      await screen.findByRole("button", {
        name: "Select all 2 matching leads",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Assign to agents" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Assign the selected leads",
    });
    const group = () =>
      within(dialog).queryByRole("group", {
        name: "Leads to take from each current agent",
      });
    // No numbers until a receiver is chosen.
    expect(group()).toBeNull();
    await user.click(within(dialog).getByRole("radio", { name: /Sara Agent/ }));
    expect(
      await within(group()).findByText("Unassigned leads"),
    ).toBeInTheDocument();
    expect(
      within(group()).getByText(/the newest leads \(highest HD number\)/),
    ).toBeInTheDocument();
    const status = () => within(group()).getByRole("status");
    expect(status()).toHaveTextContent(
      "Selected for reassignment: 0 leads · Remaining, not moved: 2 leads",
    );
    expect(
      within(dialog).getByRole("button", { name: "Nothing to move" }),
    ).toBeDisabled();
    const aliBox = within(group()).getByLabelText(
      "Leads to take from Ali Agent",
    );
    // More than Ali can give.
    await user.type(aliBox, "2");
    expect(await within(group()).findByText("At most 1")).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith(
        "/leads/distribute/preview",
        expect.objectContaining({
          body: expect.objectContaining({
            quotas: [{ from: ali.id, take: 2 }],
          }),
        }),
      ),
    );
    expect(
      within(dialog).getByRole("button", { name: "Nothing to move" }),
    ).toBeDisabled();
    // Not a whole number: nothing is asked.
    await user.clear(aliBox);
    await user.type(aliBox, "0.5");
    expect(
      await within(group()).findByText("Enter a whole number"),
    ).toBeInTheDocument();
    await user.clear(aliBox);
    await user.type(aliBox, "1");
    await waitFor(() =>
      expect(status()).toHaveTextContent(
        "Selected for reassignment: 1 lead · Remaining, not moved: 1 lead",
      ),
    );
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Assign" }),
      ).toBeEnabled(),
    );
    expect(
      mocks.api.mock.calls
        .filter(([p]) => p === "/leads/distribute/preview")
        .every(([, o]) => o.body.quotas.every((q) => Number.isInteger(q.take))),
    ).toBe(true);
    // Changed since the preview: nothing moved, the new plan to confirm.
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    expect(
      await within(dialog).findByText(/changed after the preview/),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    const sent = {
      lead_ids: rows.map((r) => r.id),
      agent_ids: [sara.id],
      never_assigned: true,
      quotas: [{ from: ali.id, take: 1 }],
    };
    await waitFor(() =>
      expect(posts).toEqual([
        ["/leads/distribute", { ...sent, token: "c".repeat(32) }],
        ["/leads/distribute", { ...sent, token: "b".repeat(32) }],
      ]),
    );
    const results = await screen.findByRole("dialog", {
      name: "Assignment results",
    });
    expect(
      within(results).getByText("Taken from: Ali Agent (1 of 1)"),
    ).toBeInTheDocument();
  });

  it("is for administrators only", async () => {
    mocks.user = { ...ali };
    open("/leads/never-assigned");
    await waitFor(() => expect(address()).not.toBe("/leads/never-assigned"));
    expect(screen.queryByRole("heading", { name: "Never Worked" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Never Worked" })).toBeNull();
  });
});
