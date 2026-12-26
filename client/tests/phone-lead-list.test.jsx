import React from "react";
import {
  afterAll,
  afterEach,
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
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { Table, ToastProvider } from "../src/components/common/UI";
import AgentLeadList from "../src/components/leads/AgentLeadList";

// Phones: an agent's lead list is a compact list, and saving a call keeps
// the agent at the same lead. The list is sorted by latest activity, so the
// refreshed list puts the called lead first (or leaves it out of a filter
// such as Missed first call); on a phone the list keeps the order it had
// until the agent changes page, filter or search. API responses are mocked.
const mocks = vi.hoisted(() => ({ api: vi.fn(), auth: { user: null } }));
vi.mock("../src/context/AuthContext", () => ({ useAuth: () => mocks.auth }));
vi.mock("../src/lib/supabase", () => ({ supabase: null }));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
const agent = {
  id: "93000000-0000-4000-8000-000000000001",
  role: "agent",
  name: "Phone list agent",
};
const lead = (n) => ({
  id: `93000000-0000-4000-8000-${String(100 + n).padStart(12, "0")}`,
  lead_no: 9300 + n,
  name: `Phone list customer ${n}`,
  email: null,
  assigned_agent: agent.id,
  phone: "+92300777000" + n,
  status: "new",
  source: "manual",
  call_due_at: "2026-12-20T05:00:00Z",
  first_call_at: null,
  last_call_at: null,
  temperature: null,
  created_at: "2026-12-20T04:00:00Z",
});
const savedAt = "2026-12-26T08:00:00Z";
// The list the server returns now, and after a call is saved.
let order, afterSave;
const originalDialog = Object.getOwnPropertyDescriptor(
  HTMLDialogElement.prototype,
  "showModal",
);
// A screen of the given width: matchMedia answers the width queries.
function screenWidth(width) {
  window.matchMedia = (query) => {
    const min = /min-width:\s*(\d+)px/.exec(query);
    const max = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: Boolean(
        (min || max) &&
        (!min || width >= Number(min[1])) &&
        (!max || width <= Number(max[1])),
      ),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  };
}
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value() {
      this.setAttribute("open", "");
    },
  });
});
afterAll(() => {
  if (originalDialog)
    Object.defineProperty(
      HTMLDialogElement.prototype,
      "showModal",
      originalDialog,
    );
  else delete HTMLDialogElement.prototype.showModal;
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.user = agent;
  order = [lead(1), lead(2), lead(3)];
  // The called lead now has the newest activity: first in the list.
  afterSave = (id) => [
    {
      ...order.find((row) => row.id === id),
      first_call_at: savedAt,
      last_call_at: savedAt,
      last_call_outcome: "No answer",
      last_call_connected: false,
    },
    ...order.filter((row) => row.id !== id),
  ];
  mocks.api.mockImplementation(async (path, options) => {
    if (path.endsWith("/calls/manual") && options?.method === "POST") {
      const id = path.split("/")[2];
      order = afterSave(id);
      return {
        id: "93000000-0000-4000-8000-0000000000c1",
        lead_id: id,
        answered: false,
        outcome: options.body.outcome,
        started_at: savedAt,
      };
    }
    if (path.startsWith("/my-leads?"))
      return { view: "assigned", data: order, count: 45, page: 1 };
    if (path === "/call-capabilities") return { manual: true, mock: false };
    return { data: [], count: 0 };
  });
});
afterEach(() => {
  delete window.matchMedia;
});
function list() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/leads"]}>
          <AgentLeadList />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const names = (view) =>
  [...view.container.querySelectorAll('tbody td[data-field="name"] b')].map(
    (b) => b.textContent,
  );
const listLoads = () =>
  mocks.api.mock.calls.filter(([path]) => path.startsWith("/my-leads?")).length;
const rowOf = (view, name) =>
  [...view.container.querySelectorAll("tbody tr")].find((tr) =>
    tr.textContent.includes(name),
  );
async function saveCall(view, name) {
  fireEvent.click(await screen.findByRole("button", { name: `Call ${name}` }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Call connected?"), {
    target: { value: "no" },
  });
  fireEvent.change(within(dialog).getByLabelText("Call outcome"), {
    target: { value: "No answer" },
  });
  const loads = listLoads();
  fireEvent.click(within(dialog).getByRole("button", { name: "Save call" }));
  await screen.findByText("Call saved");
  // The refreshed list has arrived.
  await waitFor(() => expect(listLoads()).toBeGreaterThan(loads));
  await waitFor(() => expect(rowOf(view, name)).toHaveTextContent("No answer"));
}

describe("lead lists on phones", () => {
  it("are a compact list on phones and on wider screens alike (styles decide)", async () => {
    const view = list();
    await screen.findByText("Phone list customer 1");
    expect(view.container.querySelector("table")).toHaveClass(
      "lead-record-table",
      "phone-list",
    );
    view.unmount();
    // Other tables keep their cards.
    const other = render(
      <Table columns={[{ key: "name", label: "Name" }]} rows={[lead(1)]} />,
    );
    expect(other.container.querySelector("table")).not.toHaveClass(
      "phone-list",
    );
  });

  it("keeps the agent at the same lead after saving a call on a phone", async () => {
    screenWidth(390);
    const view = list();
    await screen.findByText("Phone list customer 3");
    expect(names(view)).toEqual([
      "Phone list customer 1",
      "Phone list customer 2",
      "Phone list customer 3",
    ]);
    await saveCall(view, "Phone list customer 3");
    // The server now sorts it first; the list keeps its place, with the
    // saved call shown on it.
    expect(order[0].name).toBe("Phone list customer 3");
    expect(names(view)).toEqual([
      "Phone list customer 1",
      "Phone list customer 2",
      "Phone list customer 3",
    ]);
    expect(rowOf(view, "Phone list customer 3")).not.toHaveTextContent(
      "Missed first call",
    );
    // The next lead is called the same way, the order still kept.
    await saveCall(view, "Phone list customer 2");
    expect(names(view)).toEqual([
      "Phone list customer 1",
      "Phone list customer 2",
      "Phone list customer 3",
    ]);
  });

  it("keeps a called lead that left the filter in its place, with the call just saved", async () => {
    screenWidth(390);
    // Missed first call: once called, the lead no longer belongs.
    afterSave = (id) => order.filter((row) => row.id !== id);
    const view = list();
    await screen.findByText("Phone list customer 2");
    fireEvent.click(
      await screen.findByRole("button", { name: "Call Phone list customer 2" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Call connected?"), {
      target: { value: "no" },
    });
    fireEvent.change(within(dialog).getByLabelText("Call outcome"), {
      target: { value: "No answer" },
    });
    const loads = listLoads();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save call" }));
    await screen.findByText("Call saved");
    await waitFor(() => expect(listLoads()).toBeGreaterThan(loads));
    await waitFor(() => expect(order).toHaveLength(2));
    expect(names(view)).toEqual([
      "Phone list customer 1",
      "Phone list customer 2",
      "Phone list customer 3",
    ]);
    const called = rowOf(view, "Phone list customer 2");
    expect(called).toHaveTextContent("No answer");
    expect(called).not.toHaveTextContent("Missed first call");
  });

  it("shows the normal order again after the page changes", async () => {
    screenWidth(390);
    const view = list();
    await saveCall(view, "Phone list customer 3");
    expect(names(view)[0]).toBe("Phone list customer 1");
    const [next] = screen.getAllByRole("button", { name: /Next/ });
    fireEvent.click(next);
    await waitFor(() => expect(names(view)[0]).toBe("Phone list customer 3"));
  });

  it("leaves wider screens as they were: the refreshed order shows", async () => {
    screenWidth(1280);
    const view = list();
    await saveCall(view, "Phone list customer 3");
    await waitFor(() =>
      expect(names(view)).toEqual([
        "Phone list customer 3",
        "Phone list customer 1",
        "Phone list customer 2",
      ]),
    );
  });
});
