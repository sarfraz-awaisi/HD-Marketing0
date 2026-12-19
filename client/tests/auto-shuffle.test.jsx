import React from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "../src/App";
import { ToastProvider } from "../src/components/common/UI";
import {
  adminNavigation,
  breadcrumb,
} from "../src/components/layout/navigation";
// Update 096: administrators' Auto Shuffle page, Shadow Mode only. API
// responses are mocked; the server tests check the rules in the database.
const mocks = vi.hoisted(() => ({ api: vi.fn(), user: null }));
vi.mock("../src/context/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: false, logout: vi.fn() }),
}));
vi.mock("../src/lib/supabase", () => ({ supabase: null }));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
const ali = { id: "96100000-0000-4000-8000-000000000001", name: "Ali Agent" };
const sara = { id: "96100000-0000-4000-8000-000000000002", name: "Sara Agent" };
const settings = (extra = {}) => ({
  mode: "shadow",
  never_worked_days: 3,
  interested_days: 5,
  missed_followup_days: 6,
  low_priority_days: 2,
  low_priority_outcomes: ["Busy", "Number off", "No answer"],
  max_rotations: 2,
  cooldown_hours: 48,
  allow_previous_agents: false,
  daily_cap: 20,
  workload_cap: 300,
  contact_gap_hours: 48,
  max_agents_contacted: 3,
  uncalled_cap: 150,
  agent_daily_shuffle_cap: 10,
  total_daily_shuffle_cap: 30,
  protected_inactive_days: 15,
  receivers: [],
  agents: [ali, sara],
  ...extra,
});
const preview = {
  mode: "shadow",
  changes_made: false,
  totals: { scanned: 6, would_move: 1, excluded: 2, commitments: 1, review: { "Wrong number": 1 } },
  rule_counts: { never_worked: 2, interested: 1 },
  exclusion_counts: { protected: 1, do_not_contact: 1 },
  would_move: [
    {
      lead_id: "l1", lead_no: 11, name: "Customer One", rule: "never_worked", working_days: 4, from: ali, to: sara,
      basis: { uncalled: 3, received_today: 2, open_leads: 40 },
    },
    { lead_id: "l4", lead_no: 14, name: "Customer Four", rule: "protected_inactive", working_days: 15, from: ali, to: sara },
  ],
  excluded: [
    { lead_id: "l2", lead_no: 12, name: "Customer Two", rule: "interested", reason: "protected", working_days: 9, from: ali },
    { lead_id: "l3", lead_no: 13, name: "Customer Three", rule: "never_worked", reason: "do_not_contact", working_days: 5, from: ali },
  ],
  for_review: [
    { lead_id: "l5", lead_no: 15, name: "Customer Five", reason: "no_safe_receiver", detail: ["team_only", "worked_3_times", "day_off"], working_days: 16, protected: true, from: ali },
  ],
  distribution: [
    { agent_id: ali.id, name: ali.name, projected: 0, open_leads: 40, today_received: 0, on_leave: false, day_off: true },
    { agent_id: sara.id, name: sara.name, projected: 1, open_leads: 10, today_received: 0, on_leave: false, day_off: false },
  ],
  protected: {
    after_days: 15,
    approaching_from: 12,
    total: 4,
    listed: 2,
    states: { active: 2, approaching: 1, blocked: 0, kept: 0, review: 0, eligible: 1, waiting: 0, excluded: 0 },
  },
  protected_leads: [
    { lead_id: "l6", lead_no: 16, name: "Customer Six", state: "approaching", working_days: 13, from: ali },
    { lead_id: "l4", lead_no: 14, name: "Customer Four", state: "eligible", working_days: 15, from: ali, to: sara },
  ],
};
let current;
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
  mocks.user = { id: "96100000-0000-4000-8000-0000000000a1", role: "admin", name: "Owner" };
  current = settings();
  mocks.api.mockImplementation(async (path, options) => {
    if (path === "/auto-shuffle/settings" && options?.method === "PUT") {
      if (options.body.protected_inactive_days < 15)
        throw new Error("Choose 15 to 60 working days.");
      current = settings(options.body);
      return current;
    }
    if (path === "/auto-shuffle/settings") return current;
    if (path === "/dnc-custody/transfer") return { transferred: 2 };
    if (path === "/dnc-custody")
      return { former: [{ id: ali.id, name: ali.name, records: 2 }], receivers: [sara] };
    if (path.startsWith("/auto-shuffle/preview?")) return preview;
    return { data: [], count: 0 };
  });
});
function open(path) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

describe("Auto Shuffle (096)", () => {
  it("is under Leads in the menu", () => {
    expect(breadcrumb(adminNavigation, "/leads/auto-shuffle")).toEqual([
      "Sales",
      "Leads",
      "Auto Shuffle",
    ]);
  });

  it("offers Off, Shadow Mode and Live, and shows what would move and why", async () => {
    open("/leads/auto-shuffle");
    expect(
      await screen.findByRole("heading", { name: "Auto Shuffle" }, { timeout: 8000 }),
    ).toBeInTheDocument();
    const mode = await screen.findByRole("combobox", { name: /Mode/ });
    expect(within(mode).getAllByRole("option").map((o) => o.value)).toEqual(["off", "shadow", "live"]);
    expect(await screen.findByText(/Dry run — no lead has been moved/)).toBeInTheDocument();
    const moving = screen.getByText(/Customer One/).closest("tr");
    expect(moving).toHaveTextContent("Never worked (4 working days)");
    expect(moving).toHaveTextContent("Sara Agent");
    expect(screen.getByText(/Customer Two/).closest("tr")).toHaveTextContent("Protected lead");
    expect(screen.getByText(/Customer Three/).closest("tr")).toHaveTextContent("Do Not Contact");
    expect(screen.getByText(/Not shuffled, for review instead: Wrong number 1/)).toBeInTheDocument();
    // Update 099: why each agent was chosen, no share column, the protected pipeline.
    expect(moving).toHaveTextContent("3 not called · 2 today · 40 open");
    expect(screen.queryByRole("columnheader", { name: "Share" })).not.toBeInTheDocument();
    expect(screen.getByText(/Customer Five/).closest("tr")).toHaveTextContent(
      "Protected pipeline: No safe receiving agent (team members only, already worked it 3 times, day off)",
    );
    // Update 103: only approved leave shows; a receiver's own day off no longer counts.
    expect(screen.getByRole("columnheader", { name: "On leave (today or next work day)" })).toBeInTheDocument();
    expect(screen.queryByRole("cell", { name: "Day off" })).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /Protected pipeline: 15 working days without customer contact/ }),
    ).toBeInTheDocument();
    const protectedStats = screen.getByRole("group", { name: "Protected pipeline" });
    expect(within(protectedStats).getByText("Approaching the limit").nextSibling).toHaveTextContent("1");
    expect(within(protectedStats).getByText("Limit reached: would move").nextSibling).toHaveTextContent("1");
    const rows = screen.getAllByText(/Customer Four/).map((n) => n.closest("tr"));
    expect(rows.some((r) => r.textContent.includes("Protected, no customer contact (15 working days)"))).toBe(true);
    expect(rows.some((r) => r.textContent.includes("Limit reached: would move") && r.textContent.includes("to Sara Agent"))).toBe(true);
    expect(
      within(screen.getByRole("group", { name: "Dry run totals" })).getByText("Kept: customer commitment ahead").nextSibling,
    ).toHaveTextContent("1");
    // Lists are paged on the server.
    expect(mocks.api.mock.calls.map(([p]) => p)).toContain(
      "/auto-shuffle/preview?move_page=1&excluded_page=1&review_page=1&protected_page=1&page_size=50",
    );
    // Opening the page never posts anything.
    expect(mocks.api.mock.calls.filter(([, o]) => o?.method && o.method !== "GET")).toEqual([]);
  });

  it("no longer shows receiving eligibility on the Auto Shuffle page (update 103)", async () => {
    // Even when the dry run still reports update 100's eligibility, Auto
    // Shuffle does not use it: no Can receive column, no eligibility list.
    const withPolicy = {
      ...preview,
      distribution: [
        { ...preview.distribution[0], eligible: false, reasons: ["inactive", "not_recent"], day_off: true },
        { ...preview.distribution[1], eligible: true, reasons: [], on_leave: true },
      ],
    };
    const base = mocks.api.getMockImplementation();
    mocks.api.mockImplementation(async (path, options) =>
      path.startsWith("/auto-shuffle/preview?") ? withPolicy : base(path, options),
    );
    open("/leads/auto-shuffle");
    await screen.findByText(/Dry run — no lead has been moved/, undefined, { timeout: 8000 });
    expect(screen.queryByRole("columnheader", { name: "Can receive" })).not.toBeInTheDocument();
    const aliRow = screen.getAllByRole("row").find((r) => r.textContent.startsWith("Ali Agent0"));
    expect(within(aliRow).queryByText("Not now")).not.toBeInTheDocument();
    expect(within(aliRow).getByRole("cell", { name: "No" })).toBeInTheDocument();
    const saraRow = screen.getAllByRole("row").find((r) => r.textContent.startsWith("Sara Agent1"));
    expect(within(saraRow).getByRole("cell", { name: "Leave" })).toBeInTheDocument();
    expect(screen.queryByText("Receiving eligibility and exceptions")).not.toBeInTheDocument();
    expect(
      screen.getByText(/can receive, on the run days, whatever their own shift or day off\. Approved leave and the limits above still apply\./),
    ).toBeInTheDocument();
    expect(mocks.api.mock.calls.some(([p]) => p === "/leads/receiving")).toBe(false);
  });

  it("saves receiving agents without percentages, and the protected days", async () => {
    // Update 099: an older saved percentage is never sent back.
    current = settings({ receivers: [{ agent_id: ali.id, percent: 60 }] });
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    const aliBox = await screen.findByRole("checkbox", { name: "Ali Agent" }, { timeout: 8000 });
    expect(aliBox).toBeChecked();
    expect(screen.queryByLabelText(/percent/)).not.toBeInTheDocument();
    expect(screen.getByText("1 receiving agent chosen")).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Sara Agent" }));
    expect(screen.getByText("2 receiving agents chosen")).toBeInTheDocument();
    const days = screen.getByLabelText("Protected pipeline inactivity");
    expect(days).toHaveValue(15);
    expect(days).toHaveAttribute("min", "15");
    expect(days).toHaveAttribute("max", "60");
    expect(days).toHaveAccessibleDescription(/Without customer contact.*15–60 working days/);
    await user.clear(days);
    await user.type(days, "20");
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    const put = mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT").at(-1)[1].body;
    expect(put.receivers).toEqual([{ agent_id: ali.id }, { agent_id: sara.id }]);
    expect(put.protected_inactive_days).toBe(20);
    expect(put).not.toHaveProperty("agents");
    expect(await screen.findByText("Auto Shuffle settings saved.")).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Ali Agent" }));
    await user.click(screen.getByRole("checkbox", { name: "Sara Agent" }));
    expect(screen.getByText("Every active agent can receive")).toBeInTheDocument();
  });

  it("shows unsaved changes, and Discard puts the saved values back without saving", async () => {
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    const form = await screen.findByRole("form", { name: "Auto Shuffle settings" }, { timeout: 8000 });
    const discard = within(form).getByRole("button", { name: "Discard changes" });
    expect(within(form).getByText("All changes saved")).toBeInTheDocument();
    expect(discard).toBeDisabled();
    // Each agent's box sits in its own row with the name: clicking the name ticks it.
    await user.click(within(form).getByText("Sara Agent"));
    expect(within(form).getByRole("checkbox", { name: "Sara Agent" })).toBeChecked();
    const perAgent = within(form).getByLabelText("Daily Shuffle limit per agent");
    expect(perAgent).toHaveAccessibleDescription(/1–500 per day/);
    await user.clear(perAgent);
    await user.type(perAgent, "72");
    expect(within(form).getByText("Unsaved changes")).toBeInTheDocument();
    await user.click(discard);
    expect(perAgent).toHaveValue(10);
    expect(within(form).getByRole("checkbox", { name: "Sara Agent" })).not.toBeChecked();
    expect(within(form).getByText("All changes saved")).toBeInTheDocument();
    expect(mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT")).toEqual([]);
  });
});

describe("No holding limits (107)", () => {
  it("shows only the daily limits and moving a lead back, and saves without the old limits", async () => {
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    const form = await screen.findByRole("form", { name: "Auto Shuffle settings" }, { timeout: 8000 });
    for (const gone of [
      "Maximum automatic moves per lead",
      "Cooldown after a move",
      "Customer contact gap",
      "Maximum agents per customer",
      "Maximum open leads",
      "Maximum uncalled leads",
    ])
      expect(within(form).queryByLabelText(gone)).toBeNull();
    expect(within(form).queryByText("Lead Protection and Safety")).toBeNull();
    for (const kept of ["Daily receiving limit", "Daily Shuffle limit per agent", "Total Shuffle moves per day"])
      expect(within(form).getByLabelText(kept)).toBeInTheDocument();
    const back = within(form).getByRole("checkbox", {
      name: /Allow moving a lead back to an agent who had it before/,
    });
    expect(back).not.toBeChecked();
    await user.click(back);
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    const sent = mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT").at(-1)[1].body;
    expect(sent.allow_previous_agents).toBe(true);
    for (const key of ["max_rotations", "cooldown_hours", "contact_gap_hours", "max_agents_contacted", "workload_cap", "uncalled_cap"])
      expect(sent).not.toHaveProperty(key);
  });
});

describe("Exclude agents (102)", () => {
  it("excludes an agent, which also takes them off the receiving agents, and saves both", async () => {
    current = settings({ receivers: [{ agent_id: ali.id }], excluded_agents: [] });
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    const alone = await screen.findByRole("group", { name: /^Exclude agents/ }, { timeout: 8000 });
    const receiving = screen.getByRole("group", { name: /^Receiving agents/ });
    expect(within(alone).getByText("Auto Shuffle checks every agent's leads")).toBeInTheDocument();
    expect(within(receiving).getByRole("checkbox", { name: "Ali Agent" })).toBeChecked();

    await user.click(within(alone).getByRole("checkbox", { name: "Ali Agent" }));
    expect(within(alone).getByText("1 agent excluded")).toBeInTheDocument();
    const aliReceives = within(receiving).getByRole("checkbox", { name: /^Ali Agent/ });
    expect(aliReceives).not.toBeChecked();
    expect(aliReceives).toBeDisabled();
    expect(within(receiving).getByText("Excluded", { exact: true })).toBeInTheDocument();
    expect(within(receiving).getByText("Every active agent can receive, except excluded agents")).toBeInTheDocument();
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save settings" }));
    const put = mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT").at(-1)[1].body;
    expect(put.excluded_agents).toEqual([{ agent_id: ali.id }]);
    expect(put.receivers).toEqual([]);
    expect(await screen.findByText("Auto Shuffle settings saved.")).toBeInTheDocument();

    // Untick: Ali can be chosen to receive again.
    await user.click(within(alone).getByRole("checkbox", { name: "Ali Agent" }));
    expect(within(receiving).getByRole("checkbox", { name: "Ali Agent" })).toBeEnabled();
  });

  it("lists a disabled excluded account with the agents, says it leaves the list, and still saves", async () => {
    const gone = "96100000-0000-4000-8000-000000000009";
    current = settings({
      excluded_agents: [{ agent_id: ali.id }, { agent_id: gone }],
      excluded_inactive: [{ agent_id: gone, name: "Old Agent", reason: "Account disabled" }],
    });
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    const alone = await screen.findByRole("group", { name: /^Exclude agents/ }, { timeout: 8000 });
    // One list: every active agent, and the disabled account, labelled.
    expect(within(alone).getByRole("checkbox", { name: "Ali Agent" })).toBeChecked();
    expect(within(alone).getByRole("checkbox", { name: "Sara Agent" })).not.toBeChecked();
    expect(within(alone).getByRole("checkbox", { name: /Old Agent \(Account disabled\)/ })).toBeChecked();
    expect(within(alone).getByText(/Old Agent is no longer an active agent and will be removed/)).toBeInTheDocument();

    // The administrator excludes Sara too, and saves: it works; the disabled
    // account is left out (the CRM can exclude only active agents).
    await user.click(within(alone).getByRole("checkbox", { name: "Sara Agent" }));
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    const put = mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT").at(-1)[1].body;
    expect(put.excluded_agents).toEqual([{ agent_id: ali.id }, { agent_id: sara.id }]);
    expect(await screen.findByText("Auto Shuffle settings saved.")).toBeInTheDocument();
  });

  it("is not offered, and not sent, before the CRM has update 102", async () => {
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    await screen.findByRole("form", { name: "Auto Shuffle settings" }, { timeout: 8000 });
    expect(screen.queryByRole("group", { name: /^Exclude agents/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Sara Agent" }));
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    const put = mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT").at(-1)[1].body;
    expect(put).not.toHaveProperty("excluded_agents");
  });

  it("shows how many leads the dry run did not check", async () => {
    current = settings({ excluded_agents: [{ agent_id: ali.id }] });
    mocks.api.mockImplementation(async (path) => {
      if (path === "/auto-shuffle/settings") return current;
      if (path.startsWith("/auto-shuffle/preview?"))
        return { ...preview, totals: { ...preview.totals, left_alone: 7 } };
      return { data: [], count: 0, runs: [], total: 0 };
    });
    open("/leads/auto-shuffle");
    const totals = await screen.findByRole("group", { name: "Dry run totals" }, { timeout: 8000 });
    expect(within(totals).getByText("Not checked: excluded agents' leads").nextSibling).toHaveTextContent("7");
  });
});

describe("Run days (103)", () => {
  it("chooses the days Auto Shuffle runs, the CRM's days off included, and saves them", async () => {
    current = settings({ run_days: [1, 2, 3, 4, 5, 6] });
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    const days = await screen.findByRole("group", { name: "Run days" }, { timeout: 8000 });
    expect(within(days).getByText(/even when the CRM is closed that day/)).toBeInTheDocument();
    expect(within(days).getByText(/only approved leave stops them/)).toBeInTheDocument();
    expect(within(days).queryByText(/CRM day off/)).not.toBeInTheDocument();
    expect(within(days).getByRole("checkbox", { name: "Sunday" })).not.toBeChecked();
    expect(within(days).getByRole("status")).toHaveTextContent(
      "Runs on Monday, Tuesday, Wednesday, Thursday, Friday, Saturday",
    );
    await user.click(within(days).getByRole("checkbox", { name: "Saturday" }));
    await user.click(within(days).getByRole("checkbox", { name: "Sunday" }));
    expect(within(days).getByRole("status")).toHaveTextContent(
      "Runs on Monday, Tuesday, Wednesday, Thursday, Friday, Sunday",
    );
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    const put = mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT").at(-1)[1].body;
    expect(put.run_days).toEqual([1, 2, 3, 4, 5, 7]);
    expect(await screen.findByText("Auto Shuffle settings saved.")).toBeInTheDocument();
  });

  it("keeps one day at least, and runs on a day the CRM is closed", async () => {
    current = settings({ run_days: [7] });
    open("/leads/auto-shuffle");
    const days = await screen.findByRole("group", { name: "Run days" }, { timeout: 8000 });
    expect(within(days).getByRole("checkbox", { name: "Sunday" })).toBeDisabled();
    expect(within(days).getByRole("checkbox", { name: "Monday" })).toBeEnabled();
    expect(within(days).getByRole("status")).toHaveTextContent(/^Runs on Sunday$/);
  });

  it("says when every day is chosen", async () => {
    current = settings({ run_days: [1, 2, 3, 4, 5, 6, 7] });
    open("/leads/auto-shuffle");
    const days = await screen.findByRole("group", { name: "Run days" }, { timeout: 8000 });
    expect(within(days).getByRole("status")).toHaveTextContent(/^Runs every day$/);
  });

  it("is not offered, and not sent, before the CRM has update 103", async () => {
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    await screen.findByRole("form", { name: "Auto Shuffle settings" }, { timeout: 8000 });
    expect(screen.queryByRole("group", { name: "Run days" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Sara Agent" }));
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    const put = mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT").at(-1)[1].body;
    expect(put).not.toHaveProperty("run_days");
  });
});

describe("Do Not Contact records of a former employee (096)", () => {
  it("are moved only with an active agent, a reason and TRANSFER", async () => {
    const user = userEvent.setup();
    open("/leads/protected?tab=dnc");
    expect(
      await screen.findByText(/Ali Agent has left but still holds 2 Do Not Contact records/, {}, { timeout: 8000 }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Move former employee's records" }));
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Move 2 records" });
    expect(submit).toBeDisabled();
    await user.selectOptions(within(dialog).getByLabelText("Keep the records with"), sara.id);
    await user.type(within(dialog).getByLabelText("Reason"), "Ali left the company on Friday");
    await user.type(within(dialog).getByLabelText("Type TRANSFER to confirm"), "TRANSFE");
    expect(submit).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Type TRANSFER to confirm"), "R");
    await user.click(submit);
    const post = mocks.api.mock.calls.find(([p, o]) => p === "/dnc-custody/transfer" && o?.method === "POST");
    expect(post[1].body).toEqual({
      from_agent: ali.id,
      to_agent: sara.id,
      reason: "Ali left the company on Friday",
      confirm: "TRANSFER",
    });
    expect(await screen.findByText("2 Do Not Contact records moved. They stay blocked.")).toBeInTheDocument();
  });
});

describe("Auto Shuffle Live (101)", () => {
  const run = {
    id: "r1",
    trigger: "schedule",
    actor: "Owner",
    run_on: "2026-12-09",
    part: 1,
    status: "moved",
    planned: 2,
    moved: 1,
    skipped: 1,
    created_at: "2026-12-09T05:00:00Z",
    can_undo: true,
  };
  const runs = (extra = {}) => ({
    mode: "live",
    run_at: "10:00",
    run_until: "12:00",
    run_now_until: "16:00",
    next_run_on: "2026-12-10",
    worker_runs_job: false,
    total: 1,
    page: 1,
    page_size: 20,
    runs: [run],
    ...extra,
  });
  const moves = {
    ...run,
    moves: [
      { lead_id: "l1", lead_no: 11, name: "Customer One", rule: "never_worked", working_days: 4, status: "moved", from: ali, to: sara },
      {
        lead_id: "l9", lead_no: 19, name: "Customer Nine", rule: "interested", working_days: 6, status: "skipped",
        note: "Choose another agent: Sara Agent cannot receive leads now (held by an administrator).", from: ali, to: sara,
      },
    ],
  };
  const reviewing = {
    ...preview,
    totals: { ...preview.totals, for_review: 2 },
    for_review: [
      { lead_id: "l7", lead_no: 17, name: "Customer Seven", reason: "Wrong number", working_days: 4, from: ali },
      { lead_id: "l8", lead_no: 18, name: "Customer Eight", reason: "Not interested", working_days: 5, from: ali },
      { lead_id: "l20", lead_no: 20, name: "Customer Twenty", reason: "high_exposure", detail: 4, working_days: 6, from: ali },
    ],
  };
  beforeEach(() => {
    const base = mocks.api.getMockImplementation();
    mocks.api.mockImplementation(async (path, options) => {
      if (path === "/auto-shuffle/run") return { status: "moved", moved: 2, skipped: 0, runs: ["r2"] };
      if (path === "/auto-shuffle/runs/r1/undo") return { undone: 1, kept: 0, run: moves };
      if (path.startsWith("/auto-shuffle/runs/")) return moves;
      if (path.startsWith("/auto-shuffle/runs")) return runs({ mode: current.mode });
      if (path === "/auto-shuffle/review")
        return options.body.action === "move"
          ? {
              done: 0,
              skipped: 1,
              failed: 0,
              done_leads: [],
              not_done: [
                {
                  lead_id: "l8",
                  lead_no: 18,
                  kind: "skipped",
                  reason:
                    "It has a site visit marked scheduled for 12 Dec 2026 15:00: it stays with its agent until the visit is completed or cancelled.",
                },
              ],
            }
          : {
              done: options.body.lead_ids.length,
              skipped: 0,
              failed: 0,
              done_leads: options.body.lead_ids.map((id) => ({
                lead_id: id,
                lead_no: reviewing.for_review.find((r) => r.lead_id === id).lead_no,
              })),
              not_done: [],
            };
      if (path.startsWith("/auto-shuffle/preview?")) return reviewing;
      return base(path, options);
    });
  });

  it("switches to Live only after typing LIVE, with the run time", async () => {
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    const mode = await screen.findByRole("combobox", { name: /Mode/ }, { timeout: 8000 });
    expect(screen.getByLabelText("Live run time")).toHaveValue("10:00");
    await user.selectOptions(mode, "live");
    const save = screen.getByRole("button", { name: "Save settings" });
    expect(save).toBeDisabled();
    await user.type(screen.getByLabelText("Type LIVE to confirm"), "LIVE");
    expect(save).toBeEnabled();
    await user.click(save);
    const put = mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT").at(-1)[1].body;
    expect(put).toMatchObject({ mode: "live", confirm: "LIVE", run_at: "10:00" });
    expect(await screen.findByText(/Next run's plan \(dry run\)/)).toBeInTheDocument();
    // No run until confirmed.
    expect(mocks.api.mock.calls.some(([p]) => p === "/auto-shuffle/run")).toBe(false);
  });

  it("lists the runs with each lead, runs now and undoes, each after a confirmation", async () => {
    current = settings({ mode: "live", run_at: "10:00:00" });
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    expect(
      await screen.findByText(/Next automatic run: Thu,? 10 Dec from 10:00 \(Pakistan time; started by 12:00 at the latest/, undefined, {
        timeout: 8000,
      }),
    ).toHaveTextContent("Run now works on the run days, until 16:00");
    expect(screen.getByText(/not running the Auto Shuffle job/)).toHaveAttribute("role", "alert");
    const row = screen.getByText("Moved 1 of 2 planned · 1 skipped").closest("tr");
    expect(row).toHaveTextContent("Scheduled");
    await user.click(within(row).getByRole("button", { name: "Show leads" }));
    const leads = await screen.findByRole("region", { name: "Leads of this run" });
    expect(within(leads).getByText(/Customer Nine/).closest("tr")).toHaveTextContent(
      "Not moved: Choose another agent: Sara Agent cannot receive leads now (held by an administrator).",
    );
    await user.click(screen.getByRole("button", { name: "Run now" }));
    expect(mocks.api.mock.calls.some(([p]) => p === "/auto-shuffle/run")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Yes, move them now" }));
    expect(await screen.findByText("2 leads moved.")).toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: "Yes, undo this run" }));
    expect(await screen.findByText("1 lead moved back.")).toBeInTheDocument();
    const posts = mocks.api.mock.calls.filter(([, o]) => o?.method === "POST").map(([p]) => p);
    expect(posts).toEqual(["/auto-shuffle/run", "/auto-shuffle/runs/r1/undo"]);
  });

  it("shows exactly which leads change before applying, and reports done and not done", async () => {
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    // The review list's row (the result report names leads too).
    const row = async (name) =>
      (await screen.findAllByText(name, undefined, { timeout: 8000 }))
        .map((e) => e.closest("tr"))
        .find((tr) => tr && within(tr).queryByRole("checkbox"));
    await user.click(within(await row(/Customer Seven/)).getByRole("checkbox"));
    let form = screen.getByRole("form", { name: "Decide on the selected leads" });
    expect(within(form).getByText("1 lead selected")).toBeInTheDocument();
    // Wrong number only: that lost reason first.
    expect(within(form).getByLabelText("Lost reason")).toHaveValue("wrong_number");
    await user.click(within(form).getByRole("button", { name: "Review 1 lead before applying" }));
    let confirm = screen.getByRole("region", { name: "Confirm the decision" });
    expect(within(confirm).getByText("Close 1 lead as Lost (Wrong number)?")).toBeInTheDocument();
    expect(within(confirm).getByText(/Customer Seven/).closest("tr")).toHaveTextContent("Ali Agent");
    // Nothing is sent before the confirmation.
    expect(mocks.api.mock.calls.some(([p]) => p === "/auto-shuffle/review")).toBe(false);
    await user.click(within(confirm).getByRole("button", { name: "Yes, close as lost: 1 lead" }));
    expect(await screen.findByText("1 lead closed as Lost.")).toBeInTheDocument();
    let body = mocks.api.mock.calls.filter(([p]) => p === "/auto-shuffle/review").at(-1)[1].body;
    expect(body).toEqual({ action: "close_lost", lead_ids: ["l7"], expected: { l7: ali.id }, lost_reason: "wrong_number" });
    expect(screen.getByRole("region", { name: "Result of the decision" })).toHaveTextContent("Done: HD-000017 Customer Seven");

    // Mixed review reasons: no lost reason is chosen for the administrator.
    await user.click(within(await row(/Customer Eight/)).getByRole("checkbox"));
    await user.click(within(await row(/Customer Twenty/)).getByRole("checkbox"));
    form = screen.getByRole("form", { name: "Decide on the selected leads" });
    expect(within(form).getByLabelText("Lost reason")).toHaveValue("");
    const review = within(form).getByRole("button", { name: "Review 2 leads before applying" });
    expect(review).toBeDisabled();
    await user.selectOptions(within(form).getByLabelText("Lost reason"), "no_response");
    await user.click(review);
    confirm = screen.getByRole("region", { name: "Confirm the decision" });
    expect(confirm).toHaveTextContent("Review reasons: Not interested (1); High contact exposure (4 agents have called) (1)");
    await user.click(within(confirm).getByRole("button", { name: "Back" }));

    // Keep: a reason, then the confirmation.
    form = screen.getByRole("form", { name: "Decide on the selected leads" });
    await user.selectOptions(within(form).getByLabelText("Decision"), "keep");
    const keep = within(form).getByRole("button", { name: "Review 2 leads before applying" });
    expect(keep).toBeDisabled();
    await user.type(within(form).getByLabelText("Reason"), "Customer travelling");
    await user.click(keep);
    await user.click(screen.getByRole("button", { name: "Yes, keep with the current agent: 2 leads" }));
    body = mocks.api.mock.calls.filter(([p]) => p === "/auto-shuffle/review").at(-1)[1].body;
    expect(body).toEqual({
      action: "keep",
      lead_ids: ["l8", "l20"],
      expected: { l8: ali.id, l20: ali.id },
      days: 7,
      reason: "Customer travelling",
    });

    // Move: an agent and a reason; a lead not moved is listed with why.
    await user.click(within(await row(/Customer Eight/)).getByRole("checkbox"));
    form = screen.getByRole("form", { name: "Decide on the selected leads" });
    await user.selectOptions(within(form).getByLabelText("Decision"), "move");
    await user.selectOptions(within(form).getByLabelText("Move to"), sara.id);
    const move = within(form).getByRole("button", { name: "Review 1 lead before applying" });
    expect(move).toBeDisabled();
    await user.type(within(form).getByLabelText("Reason"), "Ali is overloaded");
    await user.click(move);
    expect(screen.getByText("Move 1 lead to Sara Agent?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Yes, move to another agent: 1 lead" }));
    body = mocks.api.mock.calls.filter(([p]) => p === "/auto-shuffle/review").at(-1)[1].body;
    expect(body).toEqual({ action: "move", lead_ids: ["l8"], expected: { l8: ali.id }, agent_id: sara.id, reason: "Ali is overloaded" });
    const result = await screen.findByRole("region", { name: "Result of the decision" });
    expect(within(result).getByRole("list", { name: "Leads not done" })).toHaveTextContent(
      "HD-000018 Customer Eight: skipped (It has a site visit marked scheduled for 12 Dec 2026 15:00: it stays with its agent until the visit is completed or cancelled.)",
    );
  });

  it("shows a missed or failed run, and the follow-up handed over with a lead", async () => {
    current = settings({ mode: "live", run_at: "10:00:00" });
    const missed = {
      ...run,
      id: "r3",
      status: "missed",
      planned: 0,
      moved: 0,
      skipped: 0,
      can_undo: false,
      reason: "Today's scheduled run did not start between 10:00 and 12:00 (the worker was not running, or Live was chosen later). No leads moved on schedule today; it runs again on the next work day.",
    };
    const base = mocks.api.getMockImplementation();
    mocks.api.mockImplementation(async (path, options) => {
      if (path.startsWith("/auto-shuffle/runs?")) return runs({ runs: [missed, run] });
      if (path === "/auto-shuffle/runs/r1")
        return {
          ...moves,
          moves: [{ ...moves.moves[0], followup: { cancelled: 1, followup_id: "f1", due_at: "2026-12-09T13:00:00Z", missed: true } }],
        };
      return base(path, options);
    });
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    const alert = await screen.findByText(/^Latest run missed/, undefined, { timeout: 8000 });
    expect(alert).toHaveAttribute("role", "alert");
    expect(alert).toHaveTextContent("did not start between 10:00 and 12:00");
    expect(screen.getByText(/^Missed: Today's scheduled run/)).toBeInTheDocument();
    const row = screen.getByText("Moved 1 of 2 planned · 1 skipped").closest("tr");
    await user.click(within(row).getByRole("button", { name: "Show leads" }));
    const leads = await screen.findByRole("region", { name: "Leads of this run" });
    expect(within(leads).getByText(/Customer One/).closest("tr")).toHaveTextContent(/Moved · follow-up handed over \(overdue: call by .+\)/);
  });
});
