import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import Layout, { TELESALES_URL } from "../src/components/layout/Layout";
import { ToastProvider } from "../src/components/common/UI";

// The Telesales CRM link in the top bar, beside the notifications, for
// every role (owner request, 2026-12-12).
const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  auth: { user: null, loading: false, logout: vi.fn() },
}));
vi.mock("../src/context/AuthContext", () => ({ useAuth: () => mocks.auth }));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original()),
  api: mocks.api,
}));
vi.mock("../src/lib/supabase", () => ({ supabase: null }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.api.mockImplementation(async (path) => {
    if (path === "/reminders") return [];
    if (path === "/security-alerts/summary") return { count: 0 };
    return { data: [], count: 0 };
  });
});

function workspace() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/"]}>
          <Routes>
            <Route element={<Layout />}>
              <Route path="/" element={<p>Workspace page</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("Telesales link in the top bar", () => {
  it.each(["admin", "agent", "staff"])(
    "gives the %s a Telesales button beside the notifications that opens the Telesales CRM in a new tab",
    async (role) => {
      mocks.auth.user = { id: `telesales-${role}`, role, name: `Test ${role}` };
      workspace();
      await screen.findByText("Workspace page");
      const link = screen.getByRole("link", {
        name: "Telesales CRM (opens in a new tab)",
      });
      expect(TELESALES_URL).toBe("https://hd-telesales.vercel.app/");
      expect(link).toHaveAttribute("href", "https://hd-telesales.vercel.app/");
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
      expect(link).toHaveTextContent("Telesales");
      const bell = screen.getByRole("button", { name: /View notifications/ });
      expect(link.nextElementSibling).toBe(bell);
    },
  );
});
