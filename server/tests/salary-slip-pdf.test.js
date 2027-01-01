import { describe, expect, it } from "vitest";
import {
  payrollMonthPdf,
  pdfText,
  rupees,
  salarySlipPdf,
  sumRupees,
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

// One month's slips in a single PDF (January 2027). Synthetic people.
const wellFormed = (pdf) => {
  const text = pdf.toString("latin1");
  expect(text.startsWith("%PDF-1.4\n")).toBe(true);
  expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
  const start = Number(/startxref\n(\d+)\n/.exec(text)[1]);
  expect(text.slice(start, start + 4)).toBe("xref");
  const offsets = [...text.slice(start).matchAll(/(\d{10}) 00000 n /g)].map(
    (m) => Number(m[1]),
  );
  offsets.forEach((at, n) =>
    expect(text.slice(at, at + String(n + 1).length + 6)).toBe(
      `${n + 1} 0 obj`,
    ),
  );
  for (const m of text.matchAll(/\/Length (\d+) >>\nstream\n/g)) {
    const body = m.index + m[0].length;
    expect(text.slice(body + Number(m[1]), body + Number(m[1]) + 10)).toBe(
      "\nendstream",
    );
  }
  return text;
};
const monthSlip = (name, uid, over = {}) =>
  slip({
    reference: `HDM-202612-${String(uid).padStart(4, "0")}-V1`,
    finalized_at: "2027-01-01T06:24:00Z",
    gross: "30000.00",
    deductions: "2231.00",
    net: "27769.00",
    calc: {
      month_name: "December 2026",
      employee: { name, uid, role: "agent", department: "Sales" },
      policy: { effective_from: "2026-12-01" },
      attendance: {
        days: 31,
        employed: 31,
        scheduled: 26,
        present: 24,
        late: 3,
        late_free: 1,
        late_charged: 1,
        late_waived: 1,
        absent: 2,
        absent_unauthorized: 1,
        absent_excused: 1,
      },
      deductions: { late: 500, absence: 1731, leave: 0 },
      items: [
        {
          kind: "earning",
          rule: "base",
          status: "charged",
          amount: 30000,
          detail: "Full month",
        },
        {
          kind: "deduction",
          rule: "late",
          day: "2026-12-05",
          status: "free",
          amount: 0,
          label: "Late arrival 1",
          detail: "20 minutes past the shift's grace",
        },
        {
          kind: "deduction",
          rule: "late",
          day: "2026-12-09",
          status: "waived",
          amount: 0,
          label: "Late arrival 2",
          detail: "31 minutes past the shift's grace",
        },
        {
          kind: "deduction",
          rule: "late",
          day: "2026-12-23",
          status: "charged",
          amount: 500,
          label: "Late arrival 3",
          detail: "44 minutes past the shift's grace",
        },
        {
          kind: "deduction",
          rule: "absence",
          day: "2026-12-16",
          status: "charged",
          amount: 1731,
          label: "Absent",
          detail: "No check-in and no approved leave",
        },
        {
          kind: "deduction",
          rule: "absence",
          day: "2026-12-04",
          status: "excused",
          amount: 0,
          label: "Absent",
          detail: "approved",
        },
        {
          kind: "deduction",
          rule: "missed_checkout",
          day: "2026-12-18",
          status: "recorded",
          amount: 0,
          label: "Missed checkout 1",
          detail: "Checked in, never checked out",
        },
      ],
    },
    ...over,
  });

describe("one month's salary slips in a single PDF", () => {
  const two = [
    monthSlip("Ayla Test", 101),
    monthSlip("Bilal Sample", 202, {
      gross: "9630.00",
      deductions: "1000.00",
      net: "8630.00",
      calc: {
        ...monthSlip("x", 1).calc,
        employee: { name: "Bilal Sample", uid: 202, role: "agent" },
        deductions: { late: 0, absence: 0, leave: 0 },
        items: [
          {
            kind: "earning",
            rule: "base",
            status: "charged",
            amount: 9630,
            detail: "15 of 31 days employed; scheduled days",
          },
          {
            kind: "deduction",
            rule: "adjustment",
            status: "charged",
            amount: 500,
            label: "Deduction",
            detail:
              "Late arrival 21 Dec: checked in 11:35, more than 15 minutes after the shift start (owner decision, 1 Jan)",
            reference: "December late fine",
          },
          {
            kind: "deduction",
            rule: "adjustment",
            status: "charged",
            amount: 500,
            label: "Deduction",
            detail: "Late arrival 24 Dec: checked in 12:34",
          },
        ],
      },
    }),
  ];

  it("is one well-formed PDF: a summary page, then one page per employee", () => {
    const text = wellFormed(payrollMonthPdf(two));
    expect(text).toContain("/Count 3");
    expect(text).toContain("(December 2026 payroll - page 1 of 3)");
    expect(text).toContain("(December 2026 payroll - page 3 of 3)");
    expect(text).toContain("/Title (Salary slips December 2026)");
  });

  it("summary: everyone's reference and pay, exact totals and deductions by type", () => {
    const text = payrollMonthPdf(two).toString("latin1");
    for (const s of [
      "(Payroll: all salary slips)",
      "(Finalized 1 Jan 2027)",
      "(2 salary slips)",
      "(Ayla Test)",
      "(HDM-202612-0101-V1)",
      "(HDM-202612-0202-V1)",
      "(Rs 39,630.00)", // gross total
      "(Rs 3,231.00)", // deductions total
      "(Rs 36,399.00)", // net total
      "(Rs 1,731.00)", // Ayla's absence column
      "(Rs 1,000.00)", // Bilal's added items
    ])
      expect(text).toContain(s);
  });

  it("each slip lists every charged day with its full reason, added items, net pay and what was not charged", () => {
    const text = payrollMonthPdf(two).toString("latin1");
    for (const s of [
      "(Salary slip: full details)",
      "(Charged by the attendance rules)",
      "(23 Dec)",
      "(Late arrival)",
      "(44 minutes past the shift's grace)",
      "(16 Dec)",
      "(Absent)",
      "(Added by an administrator)",
      "(Rs 27,769.00)",
      "(Rs 8,630.00)",
      "(RECORDED, NOT CHARGED)",
      "(Free \\(monthly allowance\\))",
      "(Waived)",
      "(Excused)",
      "(Recorded \\(no fine set\\))",
      "(ATTENDANCE THIS MONTH)",
    ])
      expect(text).toContain(s);
    // A long reason is wrapped onto lines, never cut off: joined back, the
    // grey detail lines read the whole reason and its reference.
    const details = [
      ...text.matchAll(/0\.42 0\.45 0\.52 rg [\d.]+ [\d.]+ Td \((.*)\) Tj/g),
    ]
      .map((m) => m[1].replace(/\\([\\()])/g, "$1"))
      .join(" ");
    expect(details).toContain(
      "Late arrival 21 Dec: checked in 11:35, more than 15 minutes after the shift start (owner decision, 1 Jan) (December late fine)",
    );
    expect(
      [...text.matchAll(/Td \((Late arrival 21 Dec[^)]*)\) Tj/g)].length,
    ).toBe(1);
  });

  it("a long slip continues on further pages with its name and reference", () => {
    const many = monthSlip("Cara Long", 303, {
      calc: {
        ...monthSlip("x", 1).calc,
        employee: { name: "Cara Long", uid: 303, role: "agent" },
        items: [
          { kind: "earning", rule: "base", status: "charged", amount: 30000 },
          ...Array.from({ length: 60 }, (_, n) => ({
            kind: "deduction",
            rule: "adjustment",
            status: "charged",
            amount: 500,
            label: "Deduction",
            detail: `Item ${n + 1}: a reason long enough to need a second line in the details column of the table`,
          })),
        ],
      },
    });
    const text = wellFormed(payrollMonthPdf([many]));
    const pages = Number(/\/Count (\d+)/.exec(text)[1]);
    expect(pages).toBeGreaterThan(3);
    expect(text).toContain("(Cara Long - December 2026 \\(continued\\))");
    expect(text).toContain("(Item 60: a reason long enough");
    expect(text).toContain(
      `(December 2026 payroll - page ${pages} of ${pages})`,
    );
  });

  it("adds stored amounts exactly, in paisa", () => {
    expect(sumRupees(["0.10", "0.20"])).toBe("0.30");
    expect(sumRupees([30000, "9630.00", "1731.5"])).toBe("41361.50");
    expect(sumRupees(["-500", "200"])).toBe("-300.00");
    expect(sumRupees([null, undefined])).toBe("0.00");
  });
});
