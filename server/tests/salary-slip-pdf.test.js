import { describe, expect, it } from "vitest";
import {
  pdfText,
  rupees,
  salarySlipPdf,
} from "../src/services/salarySlipPdf.js";
// Update 105: salary slip PDFs, drawn from a stored slip (synthetic).
const slip = (over = {}) => ({
  id: "s1",
  reference: "HDM-202610-0012-V1",
  version: 1,
  status: "issued",
  issued_at: "2026-11-02T06:00:00Z",
  gross: 62500,
  deductions: 1000,
  net: 61500,
  calc: {
    month_name: "October 2026",
    employee: {
      name: "Zoë (Test) Agent\\",
      uid: 12,
      role: "agent",
      department: "Sales",
    },
    policy: { effective_from: "2026-10-01" },
    attendance: { days: 31, employed: 31, late: 5, late_charged: 2 },
    deductions: { late: 1000 },
    items: [
      {
        kind: "earning",
        rule: "base",
        status: "charged",
        amount: 60000,
        detail: "Full month",
      },
      {
        kind: "earning",
        rule: "adjustment",
        status: "charged",
        amount: 2500,
        label: "Bonus",
        detail: "Target met",
      },
      ...["08", "09"].map((d) => ({
        kind: "deduction",
        rule: "late",
        status: "charged",
        amount: 500,
        day: `2026-10-${d}`,
      })),
    ],
  },
  ...over,
});

describe("salary slip PDF (105)", () => {
  it("is a well-formed one-page PDF whose cross-reference table points at each object", () => {
    const pdf = salarySlipPdf(slip());
    const text = pdf.toString("latin1");
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    const start = Number(/startxref\n(\d+)\n/.exec(text)[1]);
    expect(text.slice(start, start + 4)).toBe("xref");
    const offsets = [...text.slice(start).matchAll(/(\d{10}) 00000 n /g)].map(
      (m) => Number(m[1]),
    );
    expect(offsets).toHaveLength(7);
    offsets.forEach((at, n) =>
      expect(text.slice(at, at + 7)).toBe(`${n + 1} 0 obj`),
    );
    const length = Number(/\/Length (\d+) >>\nstream\n/.exec(text)[1]);
    const body = text.indexOf("stream\n") + 7;
    expect(text.slice(body + length, body + length + 10)).toBe("\nendstream");
    expect(text).toContain("/Count 1");
  });

  it("prints the stored amounts, the reference and the charged attendance; text is escaped", () => {
    const text = salarySlipPdf(slip()).toString("latin1");
    for (const s of [
      "Rs 60,000.00",
      "Rs 2,500.00",
      "Rs 1,000.00",
      "Rs 61,500.00",
      "HDM-202610-0012-V1",
      "October 2026",
      "Late arrivals",
      "2 day\\(s\\) charged",
    ])
      expect(text).toContain(s);
    // Parentheses and backslashes escaped; other characters made plain.
    expect(text).toContain("(Zoe \\(Test\\) Agent\\\\)");
    expect(text).not.toContain("SUPERSEDED");
    expect(
      salarySlipPdf(slip({ status: "superseded" })).toString("latin1"),
    ).toContain("SUPERSEDED");
  });

  it("formats rupees from stored values without arithmetic", () => {
    expect(rupees(60000)).toBe("Rs 60,000.00");
    expect(rupees("1234.5")).toBe("Rs 1,234.50");
    expect(rupees(0.3)).toBe("Rs 0.30");
    expect(rupees("-500")).toBe("-Rs 500.00");
    expect(rupees(null)).toBe("-");
    expect(pdfText("Aliا")).toBe("Ali?");
  });
});
