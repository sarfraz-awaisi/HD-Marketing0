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
    { lead_id: "l1", lead_no: 11, name: "Customer One", rule: "never_worked", working_days: 4, from: ali, to: sara },
  ],
  excluded: [
    { lead_id: "l2", lead_no: 12, name: "Customer Two", rule: "interested", reason: "protected", working_days: 9, from: ali },
    { lead_id: "l3", lead_no: 13, name: "Customer Three", rule: "never_worked", reason: "do_not_contact", working_days: 5, from: ali },
  ],
  truncated: false,
  distribution: [
    { agent_id: ali.id, name: ali.name, percent: 1, projected: 0, open_leads: 40, today_received: 0, on_leave: false },
    { agent_id: sara.id, name: sara.name, percent: 1, projected: 1, open_leads: 10, today_received: 0, on_leave: false },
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
      const { receivers } = options.body;
      if (receivers.length && receivers.reduce((n, r) => n + r.percent, 0) !== 100)
        throw new Error("Choose receiving percentages that add up to 100.");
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

  it("offers only Off and Shadow Mode, and shows what would move and why", async () => {
    open("/leads/auto-shuffle");
    expect(
      await screen.findByRole("heading", { name: "Auto Shuffle" }, { timeout: 8000 }),
    ).toBeInTheDocument();
    const mode = await screen.findByRole("combobox", { name: /Mode/ });
    expect(within(mode).getAllByRole("option").map((o) => o.value)).toEqual(["off", "shadow"]);
    expect(await screen.findByText(/Dry run — no lead has been moved/)).toBeInTheDocument();
    const moving = screen.getByText(/Customer One/).closest("tr");
    expect(moving).toHaveTextContent("Never worked (4 working days)");
    expect(moving).toHaveTextContent("Sara Agent");
    expect(screen.getByText(/Customer Two/).closest("tr")).toHaveTextContent("Protected lead");
    expect(screen.getByText(/Customer Three/).closest("tr")).toHaveTextContent("Do Not Contact");
    expect(screen.getByText(/Not shuffled, for review instead: Wrong number 1/)).toBeInTheDocument();
    expect(
      within(screen.getByRole("group", { name: "Dry run totals" })).getByText("Kept: customer commitment ahead").nextSibling,
    ).toHaveTextContent("1");
    // Lists are paged on the server.
    expect(mocks.api.mock.calls.map(([p]) => p)).toContain(
      "/auto-shuffle/preview?move_page=1&excluded_page=1&review_page=1&page_size=50",
    );
    // Opening the page never posts anything.
    expect(mocks.api.mock.calls.filter(([, o]) => o?.method && o.method !== "GET")).toEqual([]);
  });

  it("saves settings and shows the refusal when percentages do not add up to 100", async () => {
    const user = userEvent.setup();
    open("/leads/auto-shuffle");
    const aliPercent = await screen.findByLabelText("Ali Agent percent", {}, { timeout: 8000 });
    await user.type(aliPercent, "60");
    await user.type(screen.getByLabelText("Sara Agent percent"), "30");
    expect(screen.getByText(/Total 90% — must add up to 100/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText(/add up to 100/, { selector: "*:not(.field-hint)" })).toBeInTheDocument();
    await user.clear(screen.getByLabelText("Sara Agent percent"));
    await user.type(screen.getByLabelText("Sara Agent percent"), "40");
    await user.click(screen.getByRole("button", { name: "Save settings" }));
    const put = mocks.api.mock.calls.filter(([, o]) => o?.method === "PUT").at(-1)[1].body;
    expect(put.receivers).toEqual([
      { agent_id: ali.id, percent: 60 },
      { agent_id: sara.id, percent: 40 },
    ]);
    expect(put).not.toHaveProperty("agents");
    expect(await screen.findByText("Auto Shuffle settings saved.")).toBeInTheDocument();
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
