import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "../src/App";
import { ToastProvider } from "../src/components/common/UI";
import { receivingText } from "../src/components/leads/ReceivingEligibility";
// Update 100: who can receive leads now, the receiving limits, the leads
// waiting and administrators' exceptions, in Auto Assign Settings. API
// responses are mocked; the server tests check the policy and the batches.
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
  id: "10c00000-0000-4000-8000-0000000000a1",
  role: "admin",
  name: "Owner",
  active: true,
};
const agent = (n, name) => ({
  id: `10c00000-0000-4000-8000-0000000000b${n}`,
  role: "agent",
  name,
  active: true,
});
const ali = agent(1, "Ali"),
  sara = agent(2, "Sara");
const facts = {
  window_days: 5,
  active_days: 1,
  required_days: 3,
  new_hire: false,
  schedule_conflict: false,
};
let saved, sent, listed;
const statusFor = (values = {}) => ({
  version: 3,
  state: "on",
  batch_size: 10,
  scope: "new",
  active_since: "2026-12-01T08:00:00Z",
  updated_at: "2026-12-01T08:00:00Z",
  updated_by: owner.id,
  updated_by_name: "Owner",
  last_batch_at: null,
  last_error: null,
  last_error_at: null,
  failures: 0,
  rules: [
    { agent_id: ali.id, name: "Ali", percent: 50, balance: 0, active: true },
    { agent_id: sara.id, name: "Sara", percent: 50, balance: 0, active: true },
  ],
  problem: null,
  counts: {
    eligible: 900,
    new: 900,
    backlog: 0,
    waiting: 900,
    batches: 90,
    leftover: 0,
  },
  next: [],
  capacity: {
    protection: true,
    uncalled_cap: 150,
    open_cap: 300,
    daily_cap: 50,
  },
  receivers: [
    {
      agent_id: ali.id,
      name: "Ali",
      can_receive: true,
      reasons: [],
      room: 12,
      effective_percent: 100,
      uncalled: 138,
      open_leads: 200,
      received_today: 20,
      ...facts,
      active_days: 4,
    },
    {
      agent_id: sara.id,
      name: "Sara",
      can_receive: false,
      reasons: ["inactive", "not_recent"],
      room: 50,
      effective_percent: 0,
      uncalled: 0,
      open_leads: 0,
      received_today: 0,
      ...facts,
    },
  ],
  pending: {
    waiting: 900,
    oldest_at: "2026-12-05T08:00:00Z",
    over_1_day: 800,
    over_3_days: 100,
    held_reason: "receivers_full",
    held_since: "2026-12-07T09:00:00Z",
    next_batch: 0,
    can_receive: 1,
  },
  today: 100,
  worker: {
    running: true,
    has_job: true,
    last_run_at: "2026-12-07T09:00:00Z",
    last_status: "ok",
  },
  batches: [
    {
      id: "b1",
      created_at: "2026-12-07T08:00:00Z",
      trigger: "automatic",
      actor_name: null,
      config_version: 3,
      batch_size: 10,
      assigned: 10,
      status: "assigned",
      reason: null,
      not_receiving: 1,
      allocation: [
        { agent_id: ali.id, name: "Ali", count: 10, percent: 50 },
        { agent_id: sara.id, name: "Sara", count: 0, percent: 50 },
      ],
    },
  ],
  ...values,
});
const listFor = () => ({
  generated_at: "2026-12-07T09:00:00Z",
  policy: {
    assign: {
      window_days: 5,
      min_active_days: 3,
      require_recent: true,
      reduced_history: true,
      new_hire_days: 14,
      lookback_days: 60,
    },
    shuffle: {
      window_days: 5,
      min_active_days: 3,
      require_recent: true,
      reduced_history: false,
      new_hire_days: 0,
      lookback_days: 60,
    },
  },
  capacity: {
    protection: true,
    uncalled_cap: 150,
    open_cap: 300,
    daily_cap: 50,
  },
  agents: [
    {
      agent_id: ali.id,
      name: "Ali",
      uid: 11,
      team: null,
      in_auto_assign: true,
      in_shuffle: true,
      load: { open_leads: 200, uncalled: 138, received_today: 20 },
      assign: {
        eligible: true,
        reasons: [],
        ...facts,
        active_days: 4,
        last_active_day: "2026-12-07",
      },
      shuffle: {
        eligible: true,
        reasons: [],
        ...facts,
        active_days: 4,
        last_active_day: "2026-12-07",
      },
    },
    {
      agent_id: sara.id,
      name: "Sara",
      uid: 12,
      team: "North",
      in_auto_assign: true,
      in_shuffle: true,
      load: { open_leads: 0, uncalled: 0, received_today: 0 },
      assign: {
        eligible: false,
        reasons: ["inactive", "not_recent"],
        ...facts,
        last_active_day: null,
      },
      shuffle: {
        eligible: false,
        reasons: ["inactive", "not_recent"],
        ...facts,
        last_active_day: null,
      },
    },
  ],
  exceptions: listed,
});
beforeEach(() => {
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  mocks.user = { ...owner };
  saved = statusFor();
  sent = [];
  listed = [];
  mocks.api.mockImplementation(async (path, options = {}) => {
    if (options.method && options.method !== "GET")
      sent.push([options.method, path, options.body]);
    if (path === "/leads/auto-assign") {
      if (options.method === "PUT")
        saved = statusFor({
          ...saved,
          version: saved.version + 1,
          capacity: options.body.capacity ?? saved.capacity,
        });
      return saved;
    }
    if (path === "/leads/auto-assign/preview")
      return {
        agents: options.body.agents.map((a) => ({
          agent_id: a.agent_id,
          count: 5,
        })),
        counts: { waiting: 900, batches: 90, leftover: 0 },
        receivers: saved.receivers,
        now: [
          { agent_id: ali.id, count: 10 },
          { agent_id: sara.id, count: 0 },
        ],
      };
    if (path === "/leads/auto-assign/run")
      return {
        status: "held",
        hold: "receivers_full",
        assigned: 0,
        reason:
          "Every agent who can receive is at a limit (not called yet, open or received today): the leads wait, oldest first, until one has room.",
      };
    if (path === "/leads/receiving") return listFor();
    if (path === "/leads/receiving/exceptions") {
      listed = [
        {
          id: "e1",
          agent_id: options.body.agent_id,
          agent_name: "Sara",
          kind: options.body.kind,
          purpose: options.body.purpose,
          reason: options.body.reason,
          starts_at: "2026-12-07T09:00:00Z",
          expires_at: "2026-12-10T09:00:00Z",
          created_by_name: "Owner",
        },
      ];
      return listFor();
    }
    if (path === "/leads/receiving/exceptions/e1/end") {
      listed = [];
      return listFor();
    }
    if (path.startsWith("/leads/all?"))
      return {
        page: 1,
        limit: 20,
        count: 0,
        totals: { total: 1000, assigned: 100, unassigned: 900 },
        data: [],
      };
    if (path === "/users") return [owner, ali, sara];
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
async function settings(user) {
  open("/leads?assignment=unassigned");
  await user.click(
    await screen.findByRole("button", { name: "Auto Assign Settings" }),
  );
  return screen.findByRole("dialog", { name: "Auto Assign Settings" });
}

describe("Receiving eligibility (update 100)", () => {
  it("shows who can receive now, why not, and the leads waiting", async () => {
    const user = userEvent.setup();
    const box = await settings(user);
    expect(
      within(box).getByText(
        /^1 agent of 2 can receive now · next batch 0 leads/,
      ),
    ).toBeInTheDocument();
    expect(
      within(box).getByText(
        /^Waiting: every agent who can receive is at a limit\./,
      ),
    ).toBeInTheDocument();
    expect(
      within(box).getByText(/800 leads waiting over a day, 100 over 3 days/),
    ).toBeInTheDocument();
    // Per agent, from the preview: Sara not now, with the numbers.
    const sRow = within(box)
      .getAllByRole("row")
      .find((r) => r.textContent.startsWith("Sara"));
    expect(within(sRow).getByText("Not now")).toBeInTheDocument();
    expect(
      within(sRow).getByText(
        "Saved call outcomes on 1 of their last 5 working days with leads (needs 3)",
      ),
    ).toBeInTheDocument();
    // After the preview (debounced): the next batch's share now.
    await within(box).findByText(/10 next batch · room 12 · 100% now/);
    const aRow = within(box)
      .getAllByRole("row")
      .find((r) => r.textContent.startsWith("Ali"));
    expect(within(aRow).getByText("Can receive")).toBeInTheDocument();
    // History: who got leads, and how many could not receive.
    expect(
      within(box).getByText("Ali: 10 (1 agent could not receive)"),
    ).toBeInTheDocument();
  });

  it("sends the limits only when changed, checks them as typed, and reports a held Run now", async () => {
    const user = userEvent.setup();
    const box = await settings(user);
    const daily = within(box).getByLabelText(
      "Received today (all sources), at most",
    );
    expect(daily).toHaveValue(50);
    await user.clear(daily);
    await user.type(daily, "501");
    expect(
      within(box).getByText("Enter a received-today limit of 1 to 500."),
    ).toBeInTheDocument();
    expect(
      within(box).getByRole("button", { name: "Save settings" }),
    ).toBeDisabled();
    await user.clear(daily);
    await user.type(daily, "40");
    await user.click(
      within(box).getByRole("button", { name: "Save settings" }),
    );
    await user.click(within(box).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sent.filter(([m]) => m === "PUT")).toHaveLength(1),
    );
    expect(sent.find(([m]) => m === "PUT")[2].capacity).toEqual({
      protection: true,
      uncalled_cap: 150,
      open_cap: 300,
      daily_cap: 40,
    });
    // Saved: unchanged limits are not sent again.
    await user.click(
      within(box).getByRole("button", { name: "Save settings" }),
    );
    await user.click(within(box).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sent.filter(([m]) => m === "PUT")).toHaveLength(2),
    );
    expect(sent.filter(([m]) => m === "PUT")[1][2].capacity).toBeUndefined();
    // Limits switched off.
    await user.click(
      within(box).getByRole("checkbox", {
        name: /Only give leads to agents who can take them/,
      }),
    );
    expect(
      within(box).queryByLabelText("Received today (all sources), at most"),
    ).toBeNull();
    await user.click(
      within(box).getByRole("button", { name: "Save settings" }),
    );
    await user.click(within(box).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sent.filter(([m]) => m === "PUT")).toHaveLength(3),
    );
    expect(sent.filter(([m]) => m === "PUT")[2][2].capacity.protection).toBe(
      false,
    );
  });

  it("with a database still at 099 (no limits in the status), shows no receiving limits and saves none", async () => {
    const user = userEvent.setup();
    const { capacity, ...at099 } = statusFor();
    expect(capacity).toBeDefined();
    saved = at099;
    const box = await settings(user);
    expect(within(box).queryByText("Receiving limits")).toBeNull();
    expect(
      within(box).queryByRole("checkbox", {
        name: /Only give leads to agents who can take them/,
      }),
    ).toBeNull();
    await user.click(
      within(box).getByRole("button", { name: "Save settings" }),
    );
    await user.click(within(box).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sent.filter(([m]) => m === "PUT")).toHaveLength(1),
    );
    expect(sent.find(([m]) => m === "PUT")[2].capacity).toBeUndefined();
  });

  it("lists every agent for Auto Assignment only once opened, and adds and ends an exception with a reason", async () => {
    const user = userEvent.setup();
    const box = await settings(user);
    expect(mocks.api.mock.calls.some(([p]) => p === "/leads/receiving")).toBe(
      false,
    );
    await user.click(
      within(box).getByText("Receiving eligibility and exceptions"),
    );
    const section = await within(box).findByRole("region", {
      name: "Receiving eligibility",
    });
    const row = (await within(section).findAllByRole("row")).find((r) =>
      r.textContent.startsWith("Sara"),
    );
    // Update 103: Auto Shuffle no longer uses this list (no column for it).
    expect(
      within(row).getAllByText(
        "No saved call outcome or check-in today or on their previous working day",
      ),
    ).toHaveLength(1);
    expect(
      within(section).queryByRole("columnheader", { name: "Auto Shuffle" }),
    ).not.toBeInTheDocument();
    expect(
      within(section).getByText(/Auto Shuffle does not use this list/),
    ).toBeInTheDocument();
    await user.click(
      within(row).getByRole("button", { name: "Add an exception for Sara" }),
    );
    const save = within(row).getByRole("button", { name: "Save exception" });
    expect(save).toBeDisabled();
    await user.type(
      within(row).getByLabelText("Reason"),
      "New hire, first week",
    );
    // Update 103: new exceptions are for Auto Assignment (no "For" choice).
    expect(within(row).queryByLabelText("For")).not.toBeInTheDocument();
    await user.click(save);
    await waitFor(() =>
      expect(sent).toContainEqual([
        "POST",
        "/leads/receiving/exceptions",
        {
          agent_id: sara.id,
          kind: "activate",
          purpose: "assign",
          days: 3,
          reason: "New hire, first week",
        },
      ]),
    );
    const after = (await within(section).findAllByRole("row")).find((r) =>
      r.textContent.startsWith("Sara"),
    );
    expect(
      within(after).getByText(
        /Auto Assignment until .*: New hire, first week \(Owner\)/,
      ),
    ).toBeInTheDocument();
    await user.click(
      within(after).getByRole("button", { name: "End the exception for Sara" }),
    );
    await waitFor(() =>
      expect(sent).toContainEqual([
        "POST",
        "/leads/receiving/exceptions/e1/end",
        {},
      ]),
    );
  });

  it("explains each reason in plain words", () => {
    expect(receivingText("leave")).toBe("On approved leave");
    expect(receivingText("day_off", { schedule_conflict: true })).toMatch(
      /check their shift/,
    );
    expect(
      receivingText("uncalled_cap", { uncalled: 151 }, { uncalled_cap: 150 }),
    ).toBe("151 leads not called yet (limit 150)");
    expect(receivingText("daily_cap")).toBe("Daily limit reached");
    expect(receivingText("no_history")).toMatch(/activate them/);
  });
});
