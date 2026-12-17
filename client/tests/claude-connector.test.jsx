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
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "../src/App";
import { ToastProvider } from "../src/components/common/UI";
import {
  rememberReturn,
  returnPath,
  safeReturnPath,
} from "../src/lib/claudeConnect";
import { argsText } from "../src/pages/admin/ClaudeConnector";
// Update 106: the Claude connector's approval page and its administration.
const mocks = vi.hoisted(() => ({ api: vi.fn(), user: null }));
vi.mock("../src/context/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: false, logout: vi.fn() }),
}));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
const admin = {
  id: "c1060000-0000-4000-8000-000000000001",
  uid: 741205,
  name: "Owner",
  role: "admin",
  active: true,
};
const agent = {
  ...admin,
  id: "c1060000-0000-4000-8000-000000000002",
  name: "Agent One",
  role: "agent",
};
const ORIGIN = window.location.origin;
const resume = ORIGIN + "/api/mcp/oauth/authorize/abc123";
const details = {
  client_name: "Claude",
  redirect_host: "claude.ai",
  scopes: ["crm.read", "payroll.read"],
  allowed: true,
  refusal: null,
  connection_days: 30,
  user: { name: "Owner", role: "admin" },
};
let assign;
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
const original = window.location;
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
beforeEach(() => {
  vi.resetAllMocks();
  sessionStorage.clear();
  mocks.user = { ...admin };
  assign = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...original, origin: ORIGIN, href: original.href, assign },
  });
  mocks.api.mockImplementation(async (path) => {
    if (path.endsWith("/details")) return details;
    if (path.endsWith("/approve"))
      return { redirect_to: resume, scopes: ["crm.read"] };
    if (path.endsWith("/deny")) return { redirect_to: resume };
    if (path === "/admin/claude")
      return {
        enabled: true,
        server_url: "http://localhost:5173/api/mcp",
        connection_days: 30,
        connections: [
          {
            grant_id: "grant_abcdefghijk",
            user_name: "Owner",
            client_name: "Claude",
            scopes: ["crm.read", "payroll.read"],
            connected_at: "2026-12-16T05:00:00Z",
            expires_at: "2027-01-15T05:00:00Z",
            last_used_at: "2026-12-16T06:00:00Z",
            calls_7_days: 3,
          },
        ],
      };
    if (path.startsWith("/admin/claude/activity"))
      return [
        {
          id: 2,
          at: "2026-12-16T06:00:00Z",
          event: "tool_call",
          user_name: "Owner",
          tool: "get_calls_summary",
          args: { period: "today", agent: "Ali" },
          outcome: "ok",
          records: 2,
        },
      ];
    if (path.includes("/disconnect")) return { revoked: true };
    if (path === "/reminders") return [];
    if (path === "/security-alerts/summary") return { count: 0 };
    return { data: [], count: 0 };
  });
});
afterEach(() => {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: original,
  });
});
const posts = (suffix) =>
  mocks.api.mock.calls.filter(([path]) => path.endsWith(suffix));

describe("approving a Claude connection", () => {
  it("shows who asks, what it can read and leaves payroll off by default", async () => {
    open("/connect/claude?request=abc123");
    expect(
      await screen.findByRole("heading", { name: "Connect Claude" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/wants to read HD Marketing CRM/),
    ).toHaveTextContent(
      "Claude wants to read HD Marketing CRM reports as Owner and will return to claude.ai.",
    );
    expect(screen.getByText(/Read-only: no edits/)).toBeInTheDocument();
    const payroll = screen.getByRole("checkbox", { name: /salary & payroll/i });
    expect(payroll).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(resume));
    expect(posts("/approve")[0]).toEqual([
      "/mcp/oauth/interaction/abc123/approve",
      { method: "POST", body: { payroll: false } },
    ]);
  });
  it("sends payroll only when ticked", async () => {
    open("/connect/claude?request=abc123");
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /salary & payroll/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(posts("/approve")[0][1].body).toEqual({ payroll: true });
  });
  it("tells Claude when the person denies", async () => {
    open("/connect/claude?request=abc123");
    fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(resume));
    expect(posts("/deny")).toHaveLength(1);
  });
  it("refuses an account that may not connect", async () => {
    mocks.user = { ...agent };
    mocks.api.mockImplementation(async (path) =>
      path.endsWith("/details")
        ? {
            ...details,
            allowed: false,
            refusal:
              "Only CRM administrators can connect Claude in this version.",
          }
        : { redirect_to: resume },
    );
    open("/connect/claude?request=abc123");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only CRM administrators",
    );
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });
  it("never follows an address outside the CRM's authorization server", async () => {
    mocks.api.mockImplementation(async (path) =>
      path.endsWith("/details")
        ? details
        : { redirect_to: "https://attacker.example/callback?code=x" },
    );
    open("/connect/claude?request=abc123");
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/unexpected address/)).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });
  it("explains an expired request", async () => {
    open("/connect/claude?expired=1");
    expect(
      await screen.findByText(/expired or was already used/),
    ).toBeInTheDocument();
    expect(posts("/details")).toHaveLength(0);
  });
  it("sends a signed-out person to sign in, then back to the request", async () => {
    mocks.user = null;
    open("/connect/claude?request=abc123");
    await waitFor(() =>
      expect(returnPath()).toBe("/connect/claude?request=abc123"),
    );
    expect(posts("/details")).toHaveLength(0);
  });
  it("returns to the approval page after sign-in", async () => {
    rememberReturn("/connect/claude?request=abc123");
    open("/login");
    expect(
      await screen.findByRole("heading", { name: "Connect Claude" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(returnPath()).toBeNull());
  });
  it("accepts only the approval page as a return address, for 15 minutes", () => {
    for (const bad of [
      "/",
      "//attacker.example/connect/claude?request=a",
      "https://attacker.example/connect/claude?request=a",
      "/connect/claude?request=a&next=https://attacker.example",
      "/connect/claude?request=a/../../x",
    ])
      expect(safeReturnPath(bad), bad).toBeNull();
    rememberReturn("/connect/claude?request=a", Date.now() - 16 * 60000);
    expect(returnPath()).toBeNull();
    rememberReturn("https://attacker.example");
    expect(returnPath()).toBeNull();
  });
});

describe("Administration → Claude connector", () => {
  it("shows the address to add in Claude, connections and activity", async () => {
    open("/claude-connector");
    expect(
      await screen.findByRole("heading", { name: "Claude connector" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("http://localhost:5173/api/mcp"),
    ).toBeInTheDocument();
    const connections = (await screen.findAllByRole("table"))[0];
    expect(
      within(connections).getByText("CRM reports, Salary & payroll"),
    ).toBeInTheDocument();
    expect(await screen.findByText("get_calls_summary")).toBeInTheDocument();
    expect(screen.getByText("period: today · agent: Ali")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Claude connector" }),
    ).toBeInTheDocument();
  });
  it("disconnects after confirmation", async () => {
    open("/claude-connector");
    fireEvent.click(
      await screen.findByRole("button", { name: "Disconnect Owner's Claude" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(posts("/disconnect")[0]).toEqual([
        "/admin/claude/connections/grant_abcdefghijk/disconnect",
        { method: "POST" },
      ]),
    );
  });
  it("says when the connector is switched off", async () => {
    mocks.api.mockImplementation(async (path) =>
      path === "/admin/claude"
        ? { enabled: false, connections: [] }
        : { data: [], count: 0 },
    );
    open("/claude-connector");
    expect(await screen.findByText("Not switched on")).toBeInTheDocument();
  });
  it("is for administrators only", async () => {
    mocks.user = { ...agent };
    open("/claude-connector");
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Claude connector" }),
      ).toBeNull(),
    );
    expect(
      mocks.api.mock.calls.some(([p]) => p.startsWith("/admin/claude")),
    ).toBe(false);
  });
  it("summarizes report arguments", () => {
    expect(argsText(null)).toBe("—");
    expect(argsText({ agents: ["A", "B"], period: "this_month" })).toBe(
      "agents: A, B · period: this_month",
    );
  });
});
