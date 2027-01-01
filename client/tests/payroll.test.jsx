import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "../src/components/common/UI";
import PayrollManagement from "../src/components/attendance/payroll/PayrollManagement";
import MySalary from "../src/components/attendance/MySalary";
import { managementTabs } from "../src/components/attendance/command/AttendanceNavigation";
import {
  currentMonth,
  monthLabel,
  rupees,
  shiftMonth,
} from "../src/lib/payroll";
// Update 105: Salary & payroll screens. API responses are mocked
// (synthetic people and money); the server tests check the calculation and
// access in the database.
const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../src/lib/supabase", () => ({ supabase: null }));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
const month = currentMonth();
const person = (id, name, extra = {}) => ({
  employee: { id, name, uid: id.slice(-1), role: "agent", department: "Sales" },
  attendance: {
    days: 31,
    employed: 31,
    scheduled: 27,
    present: 20,
    late: 0,
    late_charged: 0,
    leave: 0,
    leave_allowed: 1,
    leave_extra: 0,
    unpaid_leave: 0,
    absent: 0,
    absent_pending: 0,
    missed_checkout: 0,
    holidays: 0,
    days_off: 4,
  },
  items: [{ kind: "earning", rule: "base", status: "charged", amount: 60000 }],
  issues: [],
  totals: { gross: 60000, deductions: 0, net: 60000 },
  blocking: 0,
  ...extra,
});
const overview = (run = null) => ({
  month: month + "-01",
  run,
  slips: 0,
  totals: {
    employees: 2,
    gross: 110000,
    deductions: 1000,
    net: 109000,
    over_late: 1,
    over_leave: 0,
    blocking: 1,
  },
  rows: [
    person("p1", "Ali Lead", {
      attendance: { ...person("p1", "x").attendance, late: 5, late_charged: 2 },
      totals: { gross: 60000, deductions: 1000, net: 59000 },
    }),
    person("p2", "Sara Agent", {
      issues: [
        {
          code: "corrections_pending",
          blocking: true,
          label: "1 attendance correction request(s) waiting for a decision",
        },
      ],
      blocking: 1,
      totals: { gross: 50000, deductions: 0, net: 50000 },
    }),
  ],
});
const defaults = {
  late: {
    enabled: true,
    free_per_month: 3,
    extra_grace_minutes: 0,
    fine: 500,
    exclude_corrected: false,
  },
  leave: {
    enabled: true,
    free_per_month: 1,
    free_paid: true,
    extra_multiplier: 1,
    types: ["casual", "sick", "emergency", "other"],
    unpaid_deducts: true,
  },
  absence: { enabled: false, multiplier: null },
  missed_checkout: { enabled: false, fine: null, serious_after: 3 },
  early_departure: {
    enabled: false,
    min_minutes: 30,
    free_per_month: 0,
    fine: null,
  },
  divisor: null,
  rounding: "paisa",
  show_estimate_to_employee: false,
};
function show(ui, path = "/attendance-management?tab=payroll") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  mocks.api.mockReset();
  HTMLDialogElement.prototype.showModal ||= function () {
    this.open = true;
  };
});

describe("payroll helpers (105)", () => {
  it("formats rupees from server values without arithmetic", () => {
    expect(rupees(60000)).toBe("Rs 60,000.00");
    expect(rupees("1234.5")).toBe("Rs 1,234.50");
    expect(rupees(null)).toBe("—");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2027-01", -1)).toBe("2026-12");
    expect(monthLabel("2026-12")).toBe("December 2026");
    expect(managementTabs.map(([key]) => key)).toContain("payroll");
  });
});

describe("Salary & payroll, administrators (105)", () => {
  it("monthly payroll: summary, each employee once, filters, and starting a draft", async () => {
    const user = userEvent.setup();
    mocks.api.mockImplementation(async (path, options) => {
      if (path.startsWith("/admin/attendance/payroll/overview"))
        return overview();
      if (path === "/admin/attendance/payroll/runs" && options?.method)
        return { id: "r1", status: "draft", version: 1, employees: 2 };
      throw new Error("Unexpected " + path);
    });
    show(<PayrollManagement />);
    expect(await screen.findByText("Ali Lead")).toBeTruthy();
    expect(screen.getAllByText("Ali Lead")).toHaveLength(1);
    expect(screen.getByText("Rs 109,000.00")).toBeTruthy();
    expect(screen.getByText("5 (2 charged)")).toBeTruthy();
    expect(screen.getByText("1 to resolve")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Needs attention" }));
    expect(screen.queryByText("Ali Lead")).toBeNull();
    expect(screen.getByText("Sara Agent")).toBeTruthy();
    await user.click(
      screen.getByRole("button", {
        name: `Start payroll for ${monthLabel(month)}`,
      }),
    );
    expect(mocks.api).toHaveBeenCalledWith("/admin/attendance/payroll/runs", {
      method: "POST",
      body: { month },
    });
  });

  it("lifecycle buttons follow the payroll's status and send its version", async () => {
    const user = userEvent.setup();
    mocks.api.mockImplementation(async (path, options) => {
      if (path.startsWith("/admin/attendance/payroll/overview"))
        return overview({ id: "r1", status: "review", version: 4 });
      if (options?.method === "POST") return { status: "ready", version: 5 };
      throw new Error("Unexpected " + path);
    });
    show(<PayrollManagement />);
    await user.click(
      await screen.findByRole("button", { name: "Ready for approval" }),
    );
    expect(mocks.api).toHaveBeenCalledWith(
      "/admin/attendance/payroll/runs/r1/move",
      { method: "POST", body: { to: "ready", version: 4 } },
    );
    expect(screen.queryByRole("button", { name: /Finalize/ })).toBeNull();
  });

  it("rule versions: defaults with the divisor left unchosen, from next month, structured settings only", async () => {
    const user = userEvent.setup();
    mocks.api.mockImplementation(async (path, options) => {
      if (path === "/admin/attendance/payroll/rules" && options?.method)
        return { id: "v1" };
      if (path === "/admin/attendance/payroll/rules")
        return { defaults, versions: [], closed_through: null };
      throw new Error("Unexpected " + path);
    });
    show(
      <PayrollManagement />,
      "/attendance-management?tab=payroll&view=rules",
    );
    expect(await screen.findByText(/No rules yet/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "New rule version" }));
    await user.click(screen.getByRole("button", { name: "Save rule version" }));
    const [, request] = mocks.api.mock.calls.find(
      ([p, o]) => p === "/admin/attendance/payroll/rules" && o?.method,
    );
    expect(request.body).toEqual({
      scope: "all",
      effective_from: shiftMonth(month, 1) + "-01",
      rules: defaults,
    });
    expect(JSON.stringify(request.body)).not.toMatch(/formula|sql/i);
  });

  it("rule form: a switched-on rule asks for its amount, the summary follows, and the body keeps the same shape", async () => {
    const user = userEvent.setup();
    mocks.api.mockImplementation(async (path, options) => {
      if (path === "/admin/attendance/payroll/rules" && options?.method)
        return { id: "v2" };
      if (path === "/admin/attendance/payroll/rules")
        return { defaults, versions: [], closed_through: null };
      throw new Error("Unexpected " + path);
    });
    show(
      <PayrollManagement />,
      "/attendance-management?tab=payroll&view=rules",
    );
    await user.click(
      await screen.findByRole("button", { name: "New rule version" }),
    );
    const form = screen.getByRole("dialog", {
      name: "New attendance rule version",
    });
    const glance = within(form).getByRole("complementary", {
      name: "This version at a glance",
    });
    expect(within(glance).getByText("No fine; serious after 3")).toBeTruthy();
    // Off: no fine box. On: the fine box appears and is required.
    expect(within(form).queryByLabelText(/Fine each/)).toBeNull();
    const toggle = within(form).getByRole("switch", {
      name: "Fine missed checkouts",
    });
    await user.click(toggle);
    const fine = within(form).getByLabelText(/Fine each/);
    expect(fine.required).toBe(true);
    await user.type(fine, "250");
    expect(within(glance).getByText("Rs 250.00 each")).toBeTruthy();
    // Leave types are chips; unticking one removes it.
    await user.click(within(form).getByLabelText("sick"));
    await user.click(
      within(form).getByRole("button", { name: "Save rule version" }),
    );
    const [, request] = mocks.api.mock.calls.find(
      ([p, o]) => p === "/admin/attendance/payroll/rules" && o?.method,
    );
    expect(request.body.rules).toEqual({
      ...defaults,
      missed_checkout: { enabled: true, fine: 250, serious_after: 3 },
      leave: {
        ...defaults.leave,
        types: defaults.leave.types.filter((t) => t !== "sick"),
      },
    });
  });
});

describe("Salary on My attendance (105)", () => {
  it("a finalized month downloads every slip in one PDF, from Monthly payroll and from Salary slips", async () => {
    const user = userEvent.setup();
    const blob = new Blob(["%PDF-1.4"]);
    mocks.api.mockImplementation(async (path, options) => {
      if (path.startsWith("/admin/attendance/payroll/overview"))
        return {
          ...overview({ id: "r1", status: "finalized", version: 4 }),
          slips: 2,
        };
      if (path === "/admin/attendance/payroll/runs") return [];
      if (path.startsWith("/admin/attendance/payroll/slips?month="))
        return [
          {
            id: "s1",
            month: month + "-01",
            reference: "HDM-000000-0001-V1",
            version: 1,
            status: "issued",
            net: 59000,
            issued_at: "2027-01-01T06:00:00Z",
            employee: { name: "Ali Lead" },
          },
        ];
      if (
        path === `/admin/attendance/payroll/slips/pdf?month=${month}` &&
        options?.download
      )
        return blob;
      throw new Error("Unexpected " + path);
    });
    URL.createObjectURL ||= () => "blob:x";
    URL.revokeObjectURL ||= () => {};
    show(<PayrollManagement />);
    await user.click(
      await screen.findByRole("button", { name: "Download all slips (PDF)" }),
    );
    expect(mocks.api).toHaveBeenCalledWith(
      `/admin/attendance/payroll/slips/pdf?month=${month}`,
      { download: true },
    );
    await user.click(screen.getByRole("tab", { name: /Salary slips/ }));
    await user.click(
      await screen.findByRole("button", { name: "Download all (one PDF)" }),
    );
    expect(
      mocks.api.mock.calls.filter(
        ([path]) =>
          path === `/admin/attendance/payroll/slips/pdf?month=${month}`,
      ),
    ).toHaveLength(2);
  });

  it("no download-all before a payroll is finalized", async () => {
    mocks.api.mockImplementation(async (path) => {
      if (path.startsWith("/admin/attendance/payroll/overview"))
        return overview({ id: "r1", status: "ready", version: 3 });
      throw new Error("Unexpected " + path);
    });
    show(<PayrollManagement />);
    expect(await screen.findByText("Ali Lead")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Download all slips (PDF)" }),
    ).toBeNull();
  });

  it("shows allowances, hides salary-based amounts unless allowed, and downloads own slips", async () => {
    const user = userEvent.setup();
    const blob = new Blob(["%PDF-1.4"]);
    mocks.api.mockImplementation(async (path, options) => {
      if (path.startsWith("/attendance/salary?month="))
        return {
          month: month + "-01",
          provisional: true,
          rules: defaults,
          attendance: {
            late: 2,
            late_waived: 0,
            leave: 1,
            leave_allowed: 1,
            leave_extra: 0,
            present: 9,
            unpaid_leave: 0,
            absent: 0,
            missed_checkout: 4,
            early_departure: 0,
          },
          late_fine_total: 0,
          items: [],
          estimate: null,
          estimate_shown: false,
        };
      if (path === "/attendance/salary/slips")
        return [
          {
            id: "s1",
            month_name: "November 2026",
            reference: "HDM-202611-0002-V1",
            version: 1,
            status: "issued",
            net: 59000,
            issued_at: "2026-12-01T06:00:00Z",
          },
        ];
      if (path === "/attendance/salary/slips/s1/pdf" && options?.download)
        return blob;
      throw new Error("Unexpected " + path);
    });
    URL.createObjectURL ||= () => "blob:x";
    URL.revokeObjectURL ||= () => {};
    show(<MySalary />, "/attendance?section=salary");
    const late = await screen.findByText("Late arrivals");
    expect(
      within(late.closest(".pay-allowance")).getByText("2 of 3 free"),
    ).toBeTruthy();
    expect(screen.getByText(/1 late arrival\(s\) left/)).toBeTruthy();
    expect(screen.getByText(/serious attendance violation/)).toBeTruthy();
    expect(screen.getByText(/not shown before then/)).toBeTruthy();
    expect(screen.getAllByText("Provisional").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Estimated net/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Download PDF" }));
    expect(mocks.api).toHaveBeenCalledWith("/attendance/salary/slips/s1/pdf", {
      download: true,
    });
    // Read-only: the employee view sends nothing but reads.
    expect(
      mocks.api.mock.calls.filter(([, o]) => o?.method && o.method !== "GET"),
    ).toEqual([]);
  });
});
