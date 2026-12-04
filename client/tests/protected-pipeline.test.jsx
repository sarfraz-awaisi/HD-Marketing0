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
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "../src/App";
import { ToastProvider } from "../src/components/common/UI";
import { localInput } from "../src/lib/api";
import {
  adminNavigation,
  breadcrumb,
} from "../src/components/layout/navigation";
// Update 095: the focused, protected Lead pipeline, Add to My Lead
// Pipeline after a call, Do Not Contact, administrators' Protected leads
// and follow-up change reasons. API responses are mocked; the server tests
// check the evidence, monitoring and access in the database.
const mocks = vi.hoisted(() => ({ api: vi.fn(), user: null }));
vi.mock("../src/context/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: false, logout: vi.fn() }),
}));
vi.mock("../src/lib/supabase", () => ({ supabase: null }));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
const promise =
  "This lead will remain with you and will not be transferred automatically while protected. You are still responsible for following up.";
const ali = {
  id: "95300000-0000-4000-8000-000000000001",
  role: "agent",
  name: "Ali Agent",
};
const owner = {
  id: "95300000-0000-4000-8000-0000000000a1",
  role: "admin",
  name: "Owner",
};
const status = (state, extra = {}) => ({
  id: "p-" + state,
  state,
  category: "interested",
  protected_at: "2026-11-20T10:00:00Z",
  last_activity_at: "2026-11-20T10:00:00Z",
  inactive_days: state === "active" ? 1 : state === "attention" ? 8 : 15,
  followup_due_at: null,
  followup_overdue_days: 0,
  postponements: 0,
  review_after: null,
  review_count: 0,
  extension_count: 0,
  flags: state === "active" ? [] : ["inactive_7"],
  ...extra,
});
const row = (n, extra = {}) => ({
  id: `95300000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  lead_no: 700 + n,
  name: `Customer ${n}`,
  assigned_agent: ali.id,
  phone: "+9230066000" + String(n).padStart(2, "0"),
  status: "contacted",
  source: "CSV",
  contact: "contacted",
  last_contact_at: "2026-11-05T10:00:00Z",
  last_contact_outcome: "Interested",
  last_call_at: "2026-11-05T10:00:00Z",
  last_call_outcome: "Interested",
  last_call_connected: true,
  temperature: null,
  note: null,
  next_followup_at: null,
  created_at: "2026-11-01T10:00:00Z",
  protection: null,
  contact_blocked: false,
  ...extra,
});
let leads, responses, posts;
const calls = (prefix) =>
  mocks.api.mock.calls
    .map(([path]) => path)
    .filter((path) => path.startsWith(prefix))
    .map((path) => Object.fromEntries(new URLSearchParams(path.split("?")[1])));
const sent = (path) =>
  mocks.api.mock.calls.filter(
    ([p, options]) => p === path && options?.method === "POST",
  );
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
  mocks.user = { ...ali };
  leads = [
    row(1, { protection: status("active") }),
    row(2, {
      protection: status("attention", { category: "follow_up" }),
      last_contact_outcome: "Follow-up required",
    }),
    row(3),
    row(4, { last_contact_outcome: "Not interested" }),
  ];
  responses = {};
  posts = [];
  mocks.api.mockImplementation(async (path, options) => {
    if (options?.method === "POST" || options?.method === "PATCH") {
      posts.push([path, options.body]);
      const answer = responses[path];
      if (answer instanceof Error) throw answer;
      if (answer) return answer;
      if (path.endsWith("/calls/manual")) return { id: "call-1" };
      if (path.endsWith("/protect"))
        return { protected: true, changed: true, protection: status("active") };
      return { ok: true };
    }
    if (responses[path]) return responses[path];
    if (path.startsWith("/my-leads/moved?"))
      return { data: [], count: 0, total: 0, page: 1, limit: 20 };
    if (path.startsWith("/my-leads?")) {
      const q = new URLSearchParams(path.split("?")[1]);
      return {
        data: leads,
        count: leads.length,
        page: 1,
        limit: 20,
        temperatures: { hot: 0, warm: 0, cold: 0, none: leads.length },
        ...(q.get("focus") && {
          categories: {
            interested: 2,
            follow_up: 1,
            deal_discussion: 0,
            site_visit: 0,
            protected: 2,
            needs_attention: 1,
            total: 3,
          },
        }),
      };
    }
    if (path.endsWith("/safeguards"))
      return {
        protection: null,
        can_protect: { ok: true, category: "interested" },
        contact_block: null,
      };
    if (path.startsWith("/leads/") && path.endsWith("/timeline")) return [];
    if (path.startsWith("/leads/"))
      return leads.find((l) => l.id === path.split("/")[2]);
    if (path === "/call-capabilities") return { manual: true, mock: false };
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
// The first page opened loads its code lazily; under load that can take
// more than findBy's default second.
const findTable = () => screen.findByRole("table", {}, { timeout: 8000 });
const cells = (table, column) =>
  within(table)
    .getAllByRole("row")
    .slice(1)
    .map((r) => within(r).getAllByRole("cell")[column].textContent);

describe("the focused Lead pipeline", () => {
  it("opens on the four outcomes and protected leads, by outcome and protection", async () => {
    const user = userEvent.setup();
    open("/leads/pipeline");
    const table = await findTable();
    expect(calls("/my-leads?")[0]).toEqual({
      view: "pipeline",
      page: "1",
      focus: "pipeline",
    });
    expect(
      screen.getByRole("tab", { name: "Focused pipeline" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "All called" })).toBeInTheDocument();
    // Its own outcomes, not every call outcome.
    expect(screen.queryByLabelText("Filter by call outcome")).toBe(null);
    const chips = screen.getByRole("group", {
      name: "Focused pipeline by outcome",
    });
    expect(
      within(chips)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual([
      "All3",
      "Interested2",
      "Follow-up required1",
      "Deal discussion0",
      "Site visit scheduled0",
      "Protected2",
    ]);
    expect(within(chips).getByRole("note")).toHaveTextContent(
      "1 protected lead needs attention",
    );
    // The Protection column: protected, needing attention, can be added,
    // not a pipeline outcome.
    expect(cells(table, 4)).toEqual([
      "In My Lead Pipeline · Protected",
      "Attention required",
      "Add to My Lead Pipeline",
      "—",
    ]);
    await user.click(
      within(chips).getByRole("button", { name: /^Interested/ }),
    );
    await waitFor(() =>
      expect(calls("/my-leads?").at(-1)).toEqual({
        view: "pipeline",
        page: "1",
        focus: "pipeline",
        category: "interested",
      }),
    );
    await user.selectOptions(
      screen.getByLabelText("Filter by protection"),
      "attention",
    );
    await waitFor(() =>
      expect(calls("/my-leads?").at(-1)).toMatchObject({
        category: "interested",
        protection: "attention",
      }),
    );
    expect(
      screen.getByRole("button", {
        name: "Remove filter Protection: Attention required",
      }),
    ).toBeInTheDocument();
    // All called is the earlier view, every called lead, without focus.
    await user.click(screen.getByRole("tab", { name: "All called" }));
    await waitFor(() =>
      expect(calls("/my-leads?").at(-1)).toEqual({
        view: "pipeline",
        page: "1",
      }),
    );
    expect(
      await screen.findByLabelText("Filter by call outcome"),
    ).toBeInTheDocument();
  });
  it("adds a lead to My Lead Pipeline from the list, or says what is missing", async () => {
    const user = userEvent.setup();
    const id = leads[2].id;
    responses[`/leads/${id}/protect`] = Object.assign(
      new Error(
        "Add a short note about what the customer wants, or schedule the next step (a follow-up or site visit).",
      ),
      { status: 422 },
    );
    open("/leads/pipeline");
    await user.click(
      await screen.findByRole("button", {
        name: "Add Customer 3 to My Lead Pipeline",
      }),
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(promise)).toBeInTheDocument();
    await user.type(
      within(dialog).getByLabelText("Pipeline note"),
      "Wants a plot",
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Add to My Lead Pipeline" }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Add a short note about what the customer wants, or schedule the next step (a follow-up or site visit). Your note was saved on the lead.",
    );
    expect(posts.at(-1)).toEqual([
      `/leads/${id}/protect`,
      { note: "Wants a plot" },
    ]);
    delete responses[`/leads/${id}/protect`];
    await user.click(
      within(dialog).getByRole("button", { name: "Add to My Lead Pipeline" }),
    );
    expect(
      await screen.findByText("Added to My Lead Pipeline"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(posts.at(-1)).toEqual([`/leads/${id}/protect`, {}]);
  });
});

describe("Add to My Lead Pipeline after a call", () => {
  async function saveCall(user, outcome, answered = true, n = 3) {
    open("/leads/pipeline?view=all");
    await user.click(
      await screen.findByRole("button", { name: `Call Customer ${n}` }),
    );
    const dialog = screen.getByRole("dialog");
    if (!answered)
      fireEvent.change(within(dialog).getByLabelText("Call connected?"), {
        target: { value: "no" },
      });
    else
      fireEvent.change(within(dialog).getByLabelText("Duration seconds"), {
        target: { value: "40" },
      });
    fireEvent.change(within(dialog).getByLabelText("Call outcome"), {
      target: { value: outcome },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save call" }));
    await waitFor(() =>
      expect(sent(`/leads/${leads[n - 1].id}/calls/manual`)).toHaveLength(1),
    );
    return dialog;
  }
  it.each(["Interested", "Deal discussion"])(
    "offers it after an answered %s call, with the promise, and adds the lead",
    async (outcome) => {
      const user = userEvent.setup();
      const dialog = await saveCall(user, outcome);
      expect(await within(dialog).findByText(promise)).toBeInTheDocument();
      expect(within(dialog).getByText(outcome)).toBeInTheDocument();
      await user.click(
        within(dialog).getByRole("button", { name: "Add to My Lead Pipeline" }),
      );
      expect(
        await screen.findByText("Call saved. Added to My Lead Pipeline."),
      ).toBeInTheDocument();
      expect(sent(`/leads/${leads[2].id}/protect`)).toHaveLength(1);
    },
  );
  it("is skipped with Not now; the call stays saved", async () => {
    const user = userEvent.setup();
    const dialog = await saveCall(user, "Interested");
    await user.click(
      await within(dialog).findByRole("button", { name: "Not now" }),
    );
    expect(await screen.findByText("Call saved")).toBeInTheDocument();
    expect(sent(`/leads/${leads[2].id}/protect`)).toHaveLength(0);
  });
  it("is not asked again for a lead already in the pipeline", async () => {
    const user = userEvent.setup();
    await saveCall(user, "Interested", true, 1);
    expect(await screen.findByText("Call saved")).toBeInTheDocument();
    expect(screen.queryByText(promise)).toBe(null);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
  it("is not offered after No answer", async () => {
    const user = userEvent.setup();
    await saveCall(user, "No answer", false);
    expect(await screen.findByText("Call saved")).toBeInTheDocument();
    expect(screen.queryByText(promise)).toBe(null);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("Do Not Contact", () => {
  it("shows no number and no Call button for a customer who asked not to be contacted", async () => {
    leads = [row(5, { contact_blocked: true, phone: null })];
    open("/leads/pipeline?view=all");
    const table = await findTable();
    expect(within(table).getByText("Do Not Contact")).toBeInTheDocument();
    expect(
      within(table).queryByRole("button", { name: "Call Customer 5" }),
    ).toBe(null);
    // And it cannot be added to the pipeline.
    expect(cells(table, 4)).toEqual(["—"]);
  });
  it("is recorded from the lead's page with what the customer asked", async () => {
    const user = userEvent.setup();
    const id = leads[2].id;
    open("/leads/" + id);
    const panel = await screen.findByRole(
      "region",
      { name: "Lead pipeline and contact" },
      { timeout: 8000 }, // the lead page loads lazily
    );
    expect(
      await within(panel).findByText("Not in a protected Lead pipeline."),
    ).toBeInTheDocument();
    await user.click(
      within(panel).getByRole("button", {
        name: /Customer asked not to be contacted/,
      }),
    );
    const dialog = screen.getByRole("dialog");
    const save = within(dialog).getByRole("button", {
      name: "Record Do Not Contact",
    });
    expect(save).toBeDisabled();
    await user.type(
      within(dialog).getByLabelText("What the customer asked"),
      "Asked us to stop calling",
    );
    await user.click(save);
    expect(
      await screen.findByText("Do Not Contact recorded"),
    ).toBeInTheDocument();
    expect(posts.at(-1)).toEqual([
      `/leads/${id}/do-not-contact`,
      { reason: "Asked us to stop calling" },
    ]);
  });
  it("shows a protected lead's state and the reason a lead cannot be added yet", async () => {
    const id = leads[0].id;
    responses[`/leads/${id}/safeguards`] = {
      protection: status("attention", {
        followup_due_at: "2026-11-25T10:00:00Z",
        followup_overdue_days: 2,
        flags: ["inactive_7", "followup_overdue"],
      }),
      can_protect: null,
      contact_block: null,
    };
    open("/leads/" + id);
    const panel = await screen.findByRole("region", {
      name: "Lead pipeline and contact",
    });
    expect(
      await within(panel).findByText(
        "Inactive Protected Lead — Attention Required",
      ),
    ).toBeInTheDocument();
    expect(
      within(panel).getByText("No activity for 7 working days"),
    ).toBeInTheDocument();
    expect(
      within(panel).getByText(/overdue 2 working days/),
    ).toBeInTheDocument();
    expect(
      within(panel).getByRole("button", { name: "Take out of my pipeline" }),
    ).toBeInTheDocument();
  });
});

describe("administrators' Protected leads", () => {
  beforeEach(() => {
    mocks.user = { ...owner };
    responses["/protections/overview"] = {
      totals: { protected: 140, attention: 3, review: 2, followups_overdue: 4 },
      agents: [
        {
          agent_id: ali.id,
          name: "Ali Agent",
          active: true,
          total: 140,
          interested: 100,
          follow_up: 30,
          deal_discussion: 6,
          site_visit: 4,
          recently_active: 135,
          inactive: 5,
          attention: 3,
          review: 2,
          followups_overdue: 4,
          unexplained_reschedules: 11,
          patterns: ["frequent_rescheduling"],
        },
      ],
    };
  });
  it("is under Leads in the menu", () => {
    expect(breadcrumb(adminNavigation, "/leads/protected")).toEqual([
      "Sales",
      "Leads",
      "Protected leads",
    ]);
  });
  it("shows every agent's protected leads with no limit, and patterns as warnings", async () => {
    const user = userEvent.setup();
    open("/leads/protected");
    expect(
      await screen.findByRole("heading", { name: "Protected leads" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/There is no limit on how many leads/),
    ).toBeInTheDocument();
    const totals = await screen.findByRole("group", {
      name: "Protected lead totals",
    });
    expect(totals.textContent).toBe(
      "Protected140Attention required3Needs review2Follow-ups overdue4",
    );
    const table = screen.getByRole("table");
    expect(
      within(table).getByText(
        "Frequent rescheduling without a customer request",
      ),
    ).toBeInTheDocument();
    await user.click(
      within(table).getByRole("button", { name: "Ali Agent: 2 review" }),
    );
    await waitFor(() =>
      expect(calls("/protections?").at(-1)).toEqual({
        page: "1",
        agent: ali.id,
        state: "review",
      }),
    );
  });
  it("reviews a lead: keep, extend to a date, or release, always with a reason", async () => {
    const user = userEvent.setup();
    const listRow = {
      id: "prot-1",
      lead_id: leads[1].id,
      lead_no: 702,
      name: "Customer 2",
      agent_id: ali.id,
      agent_name: "Ali Agent",
      protection: status("review", {
        flags: ["inactive_14"],
        review_count: 1,
        extension_count: 4,
      }),
      latest_answered: { outcome: "Follow-up required", at: "2026-11-05" },
    };
    const base = mocks.api.getMockImplementation();
    mocks.api.mockImplementation(async (path, options) =>
      path.startsWith("/protections?")
        ? { data: [listRow], count: 1, page: 1, limit: 20 }
        : base(path, options),
    );
    open("/leads/protected?tab=list");
    await user.click(
      await screen.findByRole("button", { name: "Review Customer 2" }),
    );
    let dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/extended 4 times/)).toBeInTheDocument();
    const keep = within(dialog).getByRole("button", { name: "Keep protected" });
    await user.type(within(dialog).getByLabelText("Reason"), "Too short");
    expect(keep).toBeDisabled();
    await user.type(
      within(dialog).getByLabelText("Reason"),
      " — still talking",
    );
    await user.click(within(dialog).getByLabelText("Extend the review date"));
    fireEvent.change(within(dialog).getByLabelText("Next review date"), {
      target: { value: "2027-01-15" },
    });
    await user.click(
      within(dialog).getByRole("button", { name: "Extend review date" }),
    );
    expect(await screen.findByText("Review date extended")).toBeInTheDocument();
    expect(posts.at(-1)).toEqual([
      "/protections/prot-1/review",
      {
        action: "extend",
        reason: "Too short — still talking",
        review_after: "2027-01-15",
      },
    ]);
    await user.click(screen.getByRole("button", { name: "Review Customer 2" }));
    dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByLabelText(/Release protection/));
    await user.type(
      within(dialog).getByLabelText("Reason"),
      "No contact for a month",
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Release protection" }),
    );
    expect(posts.at(-1)).toEqual([
      "/protections/prot-1/review",
      { action: "release", reason: "No contact for a month" },
    ]);
  });
  it("clears Do Not Contact only with a reason", async () => {
    const user = userEvent.setup();
    const base = mocks.api.getMockImplementation();
    mocks.api.mockImplementation(async (path, options) =>
      path.startsWith("/contact-blocks?")
        ? {
            data: [
              {
                id: "block-1",
                lead_id: leads[0].id,
                lead_no: 701,
                lead_name: "Customer 1",
                reason: "Asked us to stop calling",
                created_at: "2026-11-20T10:00:00Z",
                created_by_name: "Ali Agent",
                agent_name: "Ali Agent",
                other_leads: 0,
                cleared_at: null,
              },
            ],
            count: 1,
            page: 1,
            limit: 20,
          }
        : base(path, options),
    );
    open("/leads/protected?tab=dnc");
    await user.click(
      await screen.findByRole("button", {
        name: "Clear Do Not Contact for Customer 1",
      }),
    );
    expect(calls("/contact-blocks?").at(-1)).toEqual({
      page: "1",
      status: "open",
    });
    const dialog = screen.getByRole("dialog");
    const clear = within(dialog).getByRole("button", {
      name: "Clear Do Not Contact",
    });
    await user.type(
      within(dialog).getByLabelText("Reason for clearing"),
      "Oops",
    );
    expect(clear).toBeDisabled();
    await user.type(
      within(dialog).getByLabelText("Reason for clearing"),
      " — customer called back and asked for offers",
    );
    await user.click(clear);
    expect(
      await screen.findByText("Do Not Contact cleared"),
    ).toBeInTheDocument();
    expect(posts.at(-1)).toEqual([
      "/contact-blocks/block-1/clear",
      { reason: "Oops — customer called back and asked for offers" },
    ]);
  });
});

describe("follow-up time changes", () => {
  it("ask why the time moved, and show the follow-up's history", async () => {
    const user = userEvent.setup();
    const due = "2026-12-10T06:00:00.000Z";
    const followUp = {
      id: "fu-1",
      lead_id: leads[1].id,
      due_at: due,
      status: "pending",
      notes: "Call about the plot",
      leads: { lead_no: 702, name: "Customer 2" },
    };
    responses["/followups/fu-1/history"] = {
      id: "fu-1",
      postponements: 1,
      events: [
        {
          event: "created",
          at: "2026-12-01T06:00:00Z",
          actor_name: "Ali Agent",
          reason: "not_given",
          new_due_at: "2026-12-05T06:00:00Z",
        },
        {
          event: "rescheduled",
          at: "2026-12-04T06:00:00Z",
          actor_name: "Ali Agent",
          reason: "internal",
          old_due_at: "2026-12-05T06:00:00Z",
          new_due_at: due,
          note: "Office closed",
        },
      ],
    };
    const base = mocks.api.getMockImplementation();
    mocks.api.mockImplementation(async (path, options) =>
      path.startsWith("/followups?") && !options?.method
        ? { data: [followUp], count: 1 }
        : path.startsWith("/leads?limit=")
          ? { data: [leads[1]], count: 1 }
          : base(path, options),
    );
    open("/followups");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByText("Time changed")).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Internal postponement/),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("“Office closed”")).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        /Postponed 1 time without a recorded customer request/,
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByText("Why is the follow-up time changing? *"),
    ).toBe(null);
    const later = localInput("2026-12-12T06:00:00.000Z");
    fireEvent.change(
      within(dialog).getByLabelText("Date and time (Asia/Karachi)"),
      { target: { value: later } },
    );
    expect(
      within(dialog).getByText("Why is the follow-up time changing? *"),
    ).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole("button", { name: "Save record" }),
    );
    expect(
      await within(dialog).findByText(
        "Choose why the follow-up time is changing",
      ),
    ).toBeInTheDocument();
    expect(posts).toHaveLength(0);
    await user.click(
      within(dialog).getByLabelText("The customer asked for a different time"),
    );
    await user.type(
      within(dialog).getByLabelText("Change note"),
      "Customer is travelling",
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Save record" }),
    );
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0][0]).toBe("/followups/fu-1");
    expect(posts[0][1]).toMatchObject({
      due_at: "2026-12-12T06:00:00.000Z",
      change_reason: "customer_requested",
      change_note: "Customer is travelling",
    });
  });
});
