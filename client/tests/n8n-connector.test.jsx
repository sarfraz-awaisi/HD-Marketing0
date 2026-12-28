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
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "../src/App";
import { ToastProvider } from "../src/components/common/UI";
// Update 113: Claude connector → n8n tab. n8n on or off, what it may read,
// access keys shown once, Accounts PIN to allow payroll. Synthetic data.
const mocks = vi.hoisted(() => ({ api: vi.fn(), user: null }));
vi.mock("../src/context/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: false, logout: vi.fn() }),
}));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
const admin = {
  id: "c1130000-0000-4000-8000-000000000001",
  uid: 741205,
  name: "Owner",
  role: "admin",
  active: true,
};
const catalog = [
  ["business", "Business reports"],
  ["agents", "Agent performance"],
  ["teams", "Teams"],
  ["leads", "Leads & follow-ups"],
  ["kpis", "KPIs"],
  ["attendance", "Attendance"],
  ["automation", "Automation status"],
  ["payroll", "Payroll (confidential)"],
].map(([key, label]) => ({
  key,
  label,
  description: label + " description",
  reports: [label + " report"],
}));
let state;
const KEY = "hdk_n8n_" + "A".repeat(43);
function open(path) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ToastProvider>
          <App />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const showModal = Object.getOwnPropertyDescriptor(
  HTMLDialogElement.prototype,
  "showModal",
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
  if (showModal)
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", showModal);
  else delete HTMLDialogElement.prototype.showModal;
});
const fail = (message, status, code) =>
  Object.assign(new Error(message), { status, code });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.user = { ...admin };
  state = {
    server_enabled: true,
    server_url: "http://localhost:3001/api/n8n/mcp",
    api_url: "http://localhost:3001/api/n8n/v1",
    catalog,
    enabled: false,
    areas: [],
    payroll_employees: false,
    version: 1,
    keys: [],
  };
  mocks.api.mockImplementation(async (path, options = {}) => {
    if (path === "/admin/n8n") return state;
    if (path.startsWith("/admin/n8n/activity"))
      return [
        {
          id: 1,
          at: "2026-12-28T02:30:00Z",
          event: "tool_call",
          key_label: "n8n server",
          tool: "get_agents_summary",
          args: { period: "yesterday" },
          outcome: "ok",
          records: 12,
        },
      ];
    if (path === "/admin/n8n/settings") {
      if (
        options.body.areas.includes("payroll") &&
        !state.areas.includes("payroll") &&
        !options.headers?.["X-Accounts-Unlock"]
      )
        throw fail(
          "Enter your Accounts PIN to allow payroll for n8n.",
          423,
          "ACCOUNTS_UNLOCK_REQUIRED",
        );
      state = { ...state, ...options.body, version: state.version + 1 };
      return state;
    }
    if (path === "/account-security/unlock") return { token: "unlock-token" };
    if (path === "/admin/n8n/keys")
      return { id: "k1", key: KEY, expires_at: "2027-03-28T00:00:00Z" };
    if (path === "/admin/claude")
      return { enabled: true, server_url: "x", connection_days: 30, connections: [] };
    if (path.startsWith("/admin/claude/activity")) return [];
    return { data: [], count: 0 };
  });
});
const calls = (path) => mocks.api.mock.calls.filter(([p]) => p === path);

describe("Claude connector → n8n tab", () => {
  it("is a separate tab; the Claude tab stays as it was", async () => {
    open("/claude-connector");
    expect(
      await screen.findByRole("heading", { name: "Claude connector" }),
    ).toBeInTheDocument();
    expect(calls("/admin/n8n")).toHaveLength(0);
    fireEvent.click(screen.getByRole("tab", { name: "n8n" }));
    expect(
      await screen.findByRole("heading", { name: "n8n connector" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("http://localhost:3001/api/n8n/mcp"),
    ).toBeInTheDocument();
    // The HTTPS API address for n8n's HTTP Request node, beside it.
    expect(
      screen.getByText("http://localhost:3001/api/n8n/v1"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy the API address" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "n8n" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("starts with n8n off and nothing allowed, then saves the switches chosen", async () => {
    open("/claude-connector?tab=n8n");
    const main = await screen.findByRole("checkbox", { name: /n8n access off/ });
    expect(main).not.toBeChecked();
    for (const [, label] of [
      ["", "Business reports"],
      ["", "Attendance"],
      ["", "Payroll (confidential)"],
    ])
      expect(screen.getByRole("checkbox", { name: new RegExp(label.replace(/[()&]/g, ".")) })).not.toBeChecked();
    const save = screen.getByRole("button", { name: "Save n8n access" });
    expect(save).toBeDisabled();
    fireEvent.click(main);
    fireEvent.click(screen.getByRole("checkbox", { name: /Attendance/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /KPIs/ }));
    fireEvent.click(save);
    await waitFor(() => expect(calls("/admin/n8n/settings")).toHaveLength(1));
    expect(calls("/admin/n8n/settings")[0][1]).toEqual({
      method: "PUT",
      body: {
        enabled: true,
        areas: ["attendance", "kpis"],
        payroll_employees: false,
        version: 1,
      },
    });
    expect(
      await screen.findByText(/n8n access saved/),
    ).toBeInTheDocument();
  });

  it("asks for the Accounts PIN before allowing payroll", async () => {
    open("/claude-connector?tab=n8n");
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /Payroll .confidential./ }),
    );
    expect(
      screen.getByRole("checkbox", { name: /Include each employee's figures/ }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save n8n access" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Enter your Accounts PIN")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Accounts PIN"), {
      target: { value: "1234" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow payroll" }));
    await waitFor(() => expect(calls("/admin/n8n/settings")).toHaveLength(2));
    expect(calls("/account-security/unlock")[0][1]).toEqual({
      method: "POST",
      body: { pin: "1234" },
    });
    expect(calls("/admin/n8n/settings")[1][1].headers).toEqual({
      "X-Accounts-Unlock": "unlock-token",
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows a new key once, with the address to use in n8n", async () => {
    open("/claude-connector?tab=n8n");
    fireEvent.click(await screen.findByRole("button", { name: /Create key/ }));
    const form = await screen.findByRole("dialog");
    fireEvent.change(within(form).getByLabelText(/Only from these addresses/), {
      target: { value: "203.0.113.7, 198.51.100.0/24" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create key" }));
    await waitFor(() => expect(calls("/admin/n8n/keys")).toHaveLength(1));
    expect(calls("/admin/n8n/keys")[0][1].body).toEqual({
      label: "n8n server",
      days: 90,
      allowed_ips: ["203.0.113.7", "198.51.100.0/24"],
    });
    expect(await screen.findByTestId("n8n-key")).toHaveTextContent(KEY);
    fireEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    await waitFor(() => expect(screen.queryByTestId("n8n-key")).toBeNull());
  });

  it("lists n8n's activity and says when the server has it off", async () => {
    open("/claude-connector?tab=n8n");
    expect(await screen.findByText("get_agents_summary")).toBeInTheDocument();
    expect(screen.getByText("period: yesterday")).toBeInTheDocument();
  });

  it("says when the n8n connector is off on the server", async () => {
    state = { server_enabled: false, server_url: null, catalog };
    open("/claude-connector?tab=n8n");
    expect(await screen.findByText("Not switched on")).toBeInTheDocument();
    expect(screen.getByText(/n8n connector is off/)).toBeInTheDocument();
  });
});
