// Salary slips as PDF (update 105). One A4 page drawn from the slip's
// stored, finalized calculation: nothing is recalculated here and no file is
// kept anywhere (no Storage bucket, no disk). Standard PDF fonts only
// (Helvetica), so nothing is embedded. Amounts are printed exactly as the
// database computed them (numeric, 2 decimals): this file formats, it never
// adds up money.
const W = 595.28;
const H = 841.89;
const NAVY = "0.059 0.122 0.239";
const GOLD = "0.788 0.635 0.153";
const INK = "0.15 0.17 0.22";
const MUTED = "0.42 0.45 0.52";
const LINE = "0.86 0.87 0.9";
const TINT = "0.955 0.96 0.975";
const WHITE = "1 1 1";

// Helvetica widths (1/1000 em): exact for the characters amounts use,
// averages for letters (capitals are wider), for right alignment.
const widths = {
  " ": 278,
  ",": 278,
  ".": 278,
  "-": 333,
  R: 722,
  s: 500,
  "(": 333,
  ")": 333,
};
const textWidth = (text, size, bold = false) =>
  ([...text].reduce(
    (sum, ch) =>
      sum +
      (widths[ch] ||
        (/[0-9]/.test(ch)
          ? 556
          : /[A-Z]/.test(ch)
            ? 690
            : /[a-z]/.test(ch)
              ? 510
              : 556)),
    0,
  ) *
    size *
    (bold ? 1.04 : 1)) /
  1000;

// Plain printable ASCII: accents are dropped, anything else becomes "?".
export const pdfText = (value) =>
  String(value ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\x20-\x7e]/g, "?");
const escape = (value) => pdfText(value).replace(/[\\()]/g, (m) => "\\" + m);

// "60000" or 60000.5 → "Rs 60,000.50": string formatting of a value that
// already has at most 2 decimals.
export function rupees(value) {
  if (value === null || value === undefined || value === "") return "-";
  const [whole, cents = ""] = String(value).replace(/^-/, "").split(".");
  const sign = String(value).startsWith("-") ? "-" : "";
  return `${sign}Rs ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${(cents + "00").slice(0, 2)}`;
}

const dateText = (value) => {
  if (!value) return "-";
  const d = new Date(
    String(value).length === 10 ? value + "T00:00:00Z" : value,
  );
  return Number.isNaN(d.getTime())
    ? "-"
    : d.toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "Asia/Karachi",
      });
};

const RULES = {
  late: "Late arrivals",
  leave: "Leave (beyond allowance or unpaid)",
  absence: "Unauthorized absence",
  missed_checkout: "Missed checkouts",
  early_departure: "Early departures",
};

class Page {
  constructor() {
    this.ops = [];
  }
  rect(x, y, w, h, color) {
    this.ops.push(`${color} rg ${x} ${y} ${w} ${h} re f`);
  }
  line(x1, y1, x2, y2, color = LINE, width = 0.6) {
    this.ops.push(`${color} RG ${width} w ${x1} ${y1} m ${x2} ${y2} l S`);
  }
  text(
    x,
    y,
    value,
    { size = 10, bold = false, color = INK, right = false } = {},
  ) {
    const t = pdfText(value);
    const at = right ? x - textWidth(t, size, bold) : x;
    this.ops.push(
      `BT /${bold ? "F2" : "F1"} ${size} Tf ${color} rg ${at.toFixed(2)} ${y.toFixed(2)} Td (${escape(t)}) Tj ET`,
    );
  }
  stream() {
    return this.ops.join("\n");
  }
}

function itemsFor(calc, kind) {
  return (calc.items || []).filter(
    (i) =>
      i.kind === kind &&
      ["base", "recurring", "adjustment"].includes(i.rule) &&
      i.status === "charged",
  );
}

export function salarySlipPdf(slip) {
  const calc = slip.calc || {};
  const e = calc.employee || {};
  const a = calc.attendance || {};
  const p = new Page();
  const left = 40;
  const right = W - 40;

  // Heading band.
  p.rect(0, H - 96, W, 96, NAVY);
  p.rect(0, H - 100, W, 4, GOLD);
  p.text(left, H - 44, "HD MARKETING", { size: 20, bold: true, color: GOLD });
  p.text(left, H - 66, "Salary slip", { size: 12, color: WHITE });
  p.text(right, H - 44, calc.month_name || "", {
    size: 15,
    bold: true,
    color: WHITE,
    right: true,
  });
  p.text(right, H - 62, `Reference ${slip.reference}`, {
    size: 9,
    color: WHITE,
    right: true,
  });
  p.text(right, H - 76, `Version ${slip.version}`, {
    size: 9,
    color: WHITE,
    right: true,
  });

  // Employee.
  let y = H - 130;
  const pair = (x, label, value) => {
    p.text(x, y, label, { size: 8, color: MUTED });
    p.text(x, y - 13, value || "-", { size: 10.5, bold: true });
  };
  pair(left, "EMPLOYEE", e.name);
  pair(220, "EMPLOYEE ID", e.uid ? String(e.uid) : "-");
  pair(380, "ISSUED", dateText(slip.issued_at));
  y -= 36;
  pair(left, "DESIGNATION", e.job_title || e.role);
  pair(220, "DEPARTMENT", e.department);
  pair(380, "STATUS", slip.status === "superseded" ? "Superseded" : "Issued");
  y -= 30;
  p.line(left, y, right, y);

  // Earnings and deductions.
  const section = (title, rows, total, totalLabel) => {
    y -= 22;
    p.rect(left, y - 6, right - left, 20, TINT);
    p.text(left + 8, y, title, { size: 9.5, bold: true, color: NAVY });
    p.text(right - 8, y, "AMOUNT (PKR)", {
      size: 8,
      bold: true,
      color: NAVY,
      right: true,
    });
    for (const row of rows) {
      y -= 19;
      p.text(left + 8, y, row.label, { size: 9.5 });
      if (row.detail)
        p.text(220, y, row.detail.slice(0, 52), { size: 8, color: MUTED });
      p.text(right - 8, y, rupees(row.amount), { size: 9.5, right: true });
      p.line(left, y - 6, right, y - 6, LINE, 0.4);
    }
    y -= 19;
    p.text(left + 8, y, totalLabel, { size: 9.5, bold: true });
    p.text(right - 8, y, rupees(total), { size: 9.5, bold: true, right: true });
  };
  const earnings = itemsFor(calc, "earning").map((i) => ({
    label: i.rule === "base" ? "Basic salary" : i.label,
    detail: i.detail,
    amount: i.amount,
  }));
  const charged = (rule) =>
    (calc.items || []).filter((i) => i.rule === rule && i.status === "charged")
      .length;
  const deductions = [
    ...Object.entries(RULES)
      .filter(([rule]) => charged(rule) > 0)
      .map(([rule, label]) => ({
        label,
        detail: `${charged(rule)} day(s) charged under the attendance rules`,
        amount: calc.deductions?.[rule],
      })),
    ...itemsFor(calc, "deduction").map((i) => ({
      label: i.label,
      detail: i.detail,
      amount: i.amount,
    })),
  ];
  // One page: long lists are cut with a note (the full list stays in the CRM).
  const fit = (rows, max) =>
    rows.length > max
      ? [
          ...rows.slice(0, max - 1),
          {
            label: `${rows.length - max + 1} more item(s)`,
            detail: "See the payroll in the CRM",
            amount: null,
          },
        ]
      : rows;
  section("EARNINGS", fit(earnings, 8), slip.gross, "Gross earnings");
  section(
    "DEDUCTIONS",
    fit(deductions, 9),
    slip.deductions,
    "Total deductions",
  );

  // Net pay.
  y -= 34;
  p.rect(left, y - 14, right - left, 38, NAVY);
  p.rect(left, y - 14, 5, 38, GOLD);
  p.text(left + 18, y, "NET PAY", { size: 11, bold: true, color: GOLD });
  p.text(right - 14, y - 1, rupees(slip.net), {
    size: 15,
    bold: true,
    color: WHITE,
    right: true,
  });

  // Attendance summary.
  y -= 44;
  p.text(left, y, "ATTENDANCE THIS MONTH", {
    size: 9.5,
    bold: true,
    color: NAVY,
  });
  const facts = [
    ["Days in month", a.days],
    ["Days employed", a.employed],
    ["Days present", a.present],
    ["Holidays", a.holidays],
    [
      "Late arrivals",
      `${a.late ?? 0} (${a.late_free ?? 0} free, ${a.late_charged ?? 0} charged, ${a.late_waived ?? 0} waived)`,
    ],
    [
      "Approved off",
      `${a.leave ?? 0} (allowance ${a.leave_allowed ?? 0}, ${a.leave_extra ?? 0} extra)`,
    ],
    ["Unpaid leave", a.unpaid_leave],
    [
      "Absent",
      `${a.absent ?? 0} (${a.absent_unauthorized ?? 0} unauthorized, ${a.absent_excused ?? 0} excused)`,
    ],
    ["Missed checkouts", a.missed_checkout],
    ["Early departures", a.early_departure],
  ];
  facts.forEach(([label, value], n) => {
    const col = n % 2 ? 310 : left;
    if (n % 2 === 0) y -= 17;
    p.text(col, y, label, { size: 8.5, color: MUTED });
    p.text(col + 100, y, String(value ?? 0), { size: 8.5 });
  });

  // Footer.
  y -= 30;
  p.line(left, y, right, y);
  const notes = [
    "Generated by HD Marketing CRM from the finalized payroll. Amounts in Pakistani rupees (PKR).",
    calc.policy
      ? `Attendance rules in force from ${dateText(calc.policy.effective_from)}.`
      : "No attendance rules applied to this month.",
  ];
  if (slip.amendment)
    notes.push(
      `Amended ${dateText(slip.amendment.at)}: ${slip.amendment.reason}`.slice(
        0,
        110,
      ),
    );
  if (slip.status === "superseded")
    notes.push("This version was replaced by a later version of this slip.");
  for (const note of notes) {
    y -= 14;
    p.text(left, y, note, { size: 8, color: MUTED });
  }
  if (slip.status === "superseded")
    p.text(W / 2 + 90, 120, "SUPERSEDED", {
      size: 40,
      bold: true,
      color: "0.9 0.9 0.92",
      right: true,
    });

  return pdfDocument(p.stream(), slip.reference);
}

function pdfDocument(content, title) {
  return writePdf(
    [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
      `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
      `<< /Title (Salary slip ${escape(title)}) /Producer (HD Marketing CRM) >>`,
    ],
    7,
  );
}

// Several A4 pages in one document: catalog, page tree, the two fonts and
// the document information, then each page with its content.
function pdfPages(streams, title) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${streams.map((_, n) => `${6 + 2 * n} 0 R`).join(" ")}] /Count ${streams.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Title (${escape(title)}) /Producer (HD Marketing CRM) >>`,
  ];
  streams.forEach((content, n) => {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${7 + 2 * n} 0 R >>`,
      `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    );
  });
  return writePdf(objects, 5);
}

function writePdf(objects, info) {
  let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets = [];
  objects.forEach((body, n) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${n + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// ---------------------------------------------------------------------------
// One month's salary slips in a single PDF (owner request, January 2027).
// Page 1 sums up everyone; then each employee's full slip lists every charged
// day with its reason, what was recorded without a charge, net pay and the
// attendance. Drawn from the stored, finalized slips like the single slip:
// every amount is the database's, except the summary's column totals, which
// add stored amounts in whole paisa (BigInt), exactly.

const paisa = (value) => {
  const text = String(value ?? "0");
  const [whole, cents = ""] = text.replace(/^-/, "").split(".");
  const n = BigInt(whole || "0") * 100n + BigInt((cents + "00").slice(0, 2));
  return text.startsWith("-") ? -n : n;
};
export function sumRupees(values) {
  const total = values.reduce((sum, v) => sum + paisa(v), 0n);
  const size = total < 0n ? -total : total;
  return `${total < 0n ? "-" : ""}${size / 100n}.${String(size % 100n).padStart(2, "0")}`;
}

// Words onto lines no wider than the width (long words are cut).
function wrap(value, size, width) {
  const lines = [];
  let line = "";
  for (const word of pdfText(value).split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, size) <= width) line = next;
    else {
      if (line) lines.push(line);
      line = word;
      while (textWidth(line, size) > width) {
        let cut = line.length - 1;
        while (cut > 1 && textWidth(line.slice(0, cut), size) > width) cut--;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

const shortDay = (value) => {
  if (!value) return "";
  const d = new Date(String(value).slice(0, 10) + "T00:00:00Z");
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        timeZone: "UTC",
      });
};
const ITEM = {
  late: "Late arrival",
  absence: "Absent",
  missed_checkout: "Missed checkout",
  early_departure: "Early departure",
};
const STATUS = {
  free: "Free (monthly allowance)",
  waived: "Waived",
  excused: "Excused",
  recorded: "Recorded (no fine set)",
  pending_review: "Not reviewed",
  needs_divisor: "No daily rate",
};
const ruleLabel = (i) =>
  i.rule === "leave"
    ? String(i.label || "Leave").replace(/^Approved off \d+ /, "Leave ")
    : ITEM[i.rule] || i.label || "";
const byDay = (a, b) => String(a.day || "").localeCompare(String(b.day || ""));

export function payrollMonthPdf(slips) {
  const pages = [];
  const monthName = slips[0]?.calc?.month_name || "";
  const left = 40;
  const right = W - 40;
  const BOTTOM = 64;
  const newPage = () => {
    const page = new Page();
    pages.push(page);
    return page;
  };
  const band = (p, title, lines) => {
    p.rect(0, H - 96, W, 96, NAVY);
    p.rect(0, H - 100, W, 4, GOLD);
    p.text(left, H - 44, "HD MARKETING", { size: 20, bold: true, color: GOLD });
    p.text(left, H - 66, title, { size: 12, color: WHITE });
    p.text(right, H - 44, monthName, {
      size: 15,
      bold: true,
      color: WHITE,
      right: true,
    });
    lines.forEach((line, n) =>
      p.text(right, H - 62 - n * 14, line, {
        size: 9,
        color: WHITE,
        right: true,
      }),
    );
  };
  const heading = (p, y, title) => {
    p.rect(left, y - 6, right - left, 20, TINT);
    p.text(left + 8, y, title, { size: 9.5, bold: true, color: NAVY });
  };

  // ---- Page 1: everyone.
  let p = newPage();
  const finalized = slips.find((s) => s.finalized_at)?.finalized_at;
  band(p, "Payroll: all salary slips", [
    finalized ? `Finalized ${dateText(finalized)}` : "",
    `${slips.length} salary slip${slips.length === 1 ? "" : "s"}`,
  ]);
  let y = H - 130;
  const summaryHead = () => {
    heading(p, y, "SUMMARY");
    for (const [x, label, r] of [
      [178, "ID"],
      [215, "REFERENCE"],
      [410, "GROSS", true],
      [485, "DEDUCTIONS", true],
      [right - 8, "NET PAY", true],
    ])
      p.text(x, y, label, { size: 7.5, bold: true, color: NAVY, right: r });
  };
  summaryHead();
  slips.forEach((s, n) => {
    if (y - 18 < BOTTOM + 60) {
      p = newPage();
      y = H - 60;
      summaryHead();
    }
    y -= 18;
    if (n % 2) p.rect(left, y - 6, right - left, 18, TINT);
    const e = s.calc?.employee || {};
    p.text(left + 8, y, String(e.name || "-").slice(0, 24), { size: 9 });
    p.text(178, y, e.uid ? String(e.uid) : "-", { size: 8.5, color: MUTED });
    p.text(215, y, s.reference, { size: 8, color: MUTED });
    p.text(410, y, rupees(s.gross), { size: 9, right: true });
    p.text(485, y, rupees(s.deductions), { size: 9, right: true });
    p.text(right - 8, y, rupees(s.net), { size: 9, bold: true, right: true });
  });
  y -= 22;
  p.line(left, y + 12, right, y + 12, NAVY, 0.8);
  p.text(left + 8, y, "Total", { size: 9.5, bold: true });
  p.text(410, y, rupees(sumRupees(slips.map((s) => s.gross))), {
    size: 9.5,
    bold: true,
    right: true,
  });
  p.text(485, y, rupees(sumRupees(slips.map((s) => s.deductions))), {
    size: 9.5,
    bold: true,
    right: true,
  });
  p.text(right - 8, y, rupees(sumRupees(slips.map((s) => s.net))), {
    size: 9.5,
    bold: true,
    right: true,
  });

  // Deductions by type: the rules' totals, and items an administrator added.
  const cols = [
    ["LATE", (s) => s.calc?.deductions?.late],
    ["ABSENCE", (s) => s.calc?.deductions?.absence],
    ["LEAVE", (s) => s.calc?.deductions?.leave],
    [
      "OTHER",
      (s) =>
        sumRupees([
          s.calc?.deductions?.missed_checkout,
          s.calc?.deductions?.early_departure,
        ]),
    ],
    [
      "ADDED",
      (s) =>
        sumRupees(
          (s.calc?.items || [])
            .filter(
              (i) =>
                i.kind === "deduction" &&
                ["adjustment", "recurring"].includes(i.rule) &&
                i.status === "charged",
            )
            .map((i) => i.amount),
        ),
    ],
    ["TOTAL", (s) => s.deductions],
  ];
  const colX = cols.map((_, n) => 245 + n * 60.4);
  const typesHead = () => {
    heading(p, y, "DEDUCTIONS BY TYPE");
    cols.forEach(([label], n) =>
      p.text(colX[n], y, label, {
        size: 7.5,
        bold: true,
        color: NAVY,
        right: true,
      }),
    );
  };
  y -= 40;
  if (y - 40 < BOTTOM) {
    p = newPage();
    y = H - 60;
  }
  typesHead();
  slips.forEach((s, n) => {
    if (y - 18 < BOTTOM + 30) {
      p = newPage();
      y = H - 60;
      typesHead();
    }
    y -= 18;
    if (n % 2) p.rect(left, y - 6, right - left, 18, TINT);
    p.text(left + 8, y, String(s.calc?.employee?.name || "-").slice(0, 28), {
      size: 9,
    });
    cols.forEach(([label, get], c) =>
      p.text(colX[c], y, rupees(get(s) ?? 0), {
        size: 8,
        bold: label === "TOTAL",
        right: true,
      }),
    );
  });
  y -= 30;
  for (const note of [
    "Amounts in Pakistani rupees (PKR), from the finalized payroll. Other: missed checkouts and early departures.",
    "Added: deductions an administrator entered with a reason. Each employee's full slip follows, every charged day",
    "with its reason.",
  ]) {
    if (y < BOTTOM) break;
    p.text(left, y, note, { size: 8, color: MUTED });
    y -= 12;
  }

  // ---- Each employee: the full slip.
  for (const slip of slips) {
    const calc = slip.calc || {};
    const e = calc.employee || {};
    const a = calc.attendance || {};
    p = newPage();
    band(p, "Salary slip: full details", [
      `Reference ${slip.reference}`,
      `Version ${slip.version}`,
    ]);
    y = H - 130;
    const need = (height, again) => {
      if (y - height >= BOTTOM) return;
      p = newPage();
      p.text(left, H - 40, `${pdfText(e.name)} - ${monthName} (continued)`, {
        size: 10,
        bold: true,
        color: NAVY,
      });
      p.text(right, H - 40, slip.reference, {
        size: 8,
        color: MUTED,
        right: true,
      });
      p.line(left, H - 48, right, H - 48);
      y = H - 72;
      if (again) again();
    };
    const pair = (x, label, value) => {
      p.text(x, y, label, { size: 8, color: MUTED });
      p.text(x, y - 13, value || "-", { size: 10.5, bold: true });
    };
    pair(left, "EMPLOYEE", e.name);
    pair(220, "EMPLOYEE ID", e.uid ? String(e.uid) : "-");
    pair(380, "ISSUED", dateText(slip.issued_at));
    y -= 36;
    pair(
      left,
      "DESIGNATION",
      e.job_title ||
        (e.role ? e.role[0].toUpperCase() + e.role.slice(1) : null),
    );
    pair(220, "DEPARTMENT", e.department);
    pair(380, "STATUS", slip.status === "superseded" ? "Superseded" : "Issued");
    y -= 30;
    p.line(left, y, right, y);

    // A table: date, item, details (wrapped), amount or status. The title
    // sits in the band with the details and amount labels.
    const table = (title, columns, rows, total) => {
      const head = () => {
        heading(p, y, title);
        p.text(195, y, columns[0], { size: 7.5, bold: true, color: NAVY });
        p.text(right - 8, y, columns[1], {
          size: 7.5,
          bold: true,
          color: NAVY,
          right: true,
        });
      };
      const valueWidth =
        Math.max(60, ...rows.map((r) => textWidth(pdfText(r.value || ""), 9))) +
        14;
      y -= 22;
      need(44);
      head();
      if (!rows.length) {
        y -= 17;
        p.text(left + 8, y, "None", { size: 9, color: MUTED });
      }
      for (const row of rows) {
        if (row.group) {
          need(40, head);
          y -= 17;
          p.text(left + 8, y, row.group, {
            size: 8,
            bold: true,
            color: MUTED,
          });
          continue;
        }
        const lines = wrap(row.detail || "", 8, right - 8 - valueWidth - 195);
        need(8 + lines.length * 11 + 10, head);
        y -= 16;
        p.text(left + 8, y, row.day || "", { size: 9 });
        p.text(95, y, String(row.label || "").slice(0, 19), { size: 9 });
        lines.forEach((line, n) =>
          p.text(195, y - n * 11, line, { size: 8, color: MUTED }),
        );
        p.text(right - 8, y, row.value, {
          size: 9,
          right: true,
          color: row.muted ? MUTED : INK,
        });
        y -= (lines.length - 1) * 11;
        p.line(left, y - 6, right, y - 6, LINE, 0.4);
      }
      if (total) {
        need(24, head);
        y -= 19;
        p.text(left + 8, y, total[0], { size: 9.5, bold: true });
        p.text(right - 8, y, rupees(total[1]), {
          size: 9.5,
          bold: true,
          right: true,
        });
      }
    };
    const items = calc.items || [];
    table(
      "EARNINGS",
      ["DETAILS", "AMOUNT (PKR)"],
      items
        .filter((i) => i.kind === "earning" && i.status === "charged")
        .map((i) => ({
          label: i.rule === "base" ? "Basic salary" : i.label,
          detail: i.detail,
          value: rupees(i.amount),
        })),
      ["Gross earnings", slip.gross],
    );
    const ruleRows = items
      .filter(
        (i) =>
          i.kind === "deduction" &&
          i.status === "charged" &&
          !["adjustment", "recurring"].includes(i.rule),
      )
      .sort(byDay)
      .map((i) => ({
        day: shortDay(i.day),
        label: ruleLabel(i),
        detail: i.detail,
        value: rupees(i.amount),
      }));
    const addedRows = items
      .filter(
        (i) =>
          i.kind === "deduction" &&
          i.status === "charged" &&
          ["adjustment", "recurring"].includes(i.rule),
      )
      .map((i) => ({
        label: i.label,
        detail: i.reference ? `${i.detail} (${i.reference})` : i.detail,
        value: rupees(i.amount),
      }));
    table(
      "DEDUCTIONS",
      ["DETAILS", "AMOUNT (PKR)"],
      [
        ...(ruleRows.length
          ? [{ group: "Charged by the attendance rules" }, ...ruleRows]
          : []),
        ...(addedRows.length
          ? [{ group: "Added by an administrator" }, ...addedRows]
          : []),
      ],
      ["Total deductions", slip.deductions],
    );

    // Net pay.
    need(60);
    y -= 34;
    p.rect(left, y - 14, right - left, 38, NAVY);
    p.rect(left, y - 14, 5, 38, GOLD);
    p.text(left + 18, y, "NET PAY", { size: 11, bold: true, color: GOLD });
    p.text(right - 14, y - 1, rupees(slip.net), {
      size: 15,
      bold: true,
      color: WHITE,
      right: true,
    });
    y -= 20;

    // Recorded without a charge: free, waived, excused, not reviewed.
    const quiet = items
      .filter(
        (i) =>
          i.kind !== "earning" &&
          !["adjustment", "recurring", "base"].includes(i.rule) &&
          i.status !== "charged",
      )
      .sort(byDay)
      .map((i) => ({
        day: shortDay(i.day),
        label: ruleLabel(i),
        detail: i.detail,
        value: STATUS[i.status] || i.status || "",
        muted: true,
      }));
    table("RECORDED, NOT CHARGED", ["DETAILS", "STATUS"], quiet, null);

    // Attendance summary.
    const facts = [
      ["Days in month", a.days],
      ["Days employed", a.employed],
      ["Working days", a.scheduled],
      ["Days present", a.present],
      ["Holidays", a.holidays],
      ["Days off", a.days_off],
      [
        "Late arrivals",
        `${a.late ?? 0} (${a.late_free ?? 0} free, ${a.late_charged ?? 0} charged, ${a.late_waived ?? 0} waived)`,
      ],
      [
        "Approved off",
        `${a.leave ?? 0} (allowance ${a.leave_allowed ?? 0}, ${a.leave_extra ?? 0} extra)`,
      ],
      ["Unpaid leave", a.unpaid_leave],
      [
        "Absent",
        `${a.absent ?? 0} (${a.absent_unauthorized ?? 0} unauthorized, ${a.absent_excused ?? 0} excused)`,
      ],
      ["Missed checkouts", a.missed_checkout],
      ["Early departures", a.early_departure],
    ];
    need(40 + Math.ceil(facts.length / 2) * 17);
    y -= 30;
    p.text(left, y, "ATTENDANCE THIS MONTH", {
      size: 9.5,
      bold: true,
      color: NAVY,
    });
    facts.forEach(([label, value], n) => {
      const col = n % 2 ? 310 : left;
      if (n % 2 === 0) y -= 17;
      p.text(col, y, label, { size: 8.5, color: MUTED });
      p.text(col + 100, y, String(value ?? 0), { size: 8.5 });
    });
    const notes = [
      calc.policy
        ? `Attendance rules in force from ${dateText(calc.policy.effective_from)}. Amounts in PKR, from the finalized payroll.`
        : "No attendance rules applied to this month. Amounts in PKR, from the finalized payroll.",
    ];
    if (slip.amendment)
      notes.push(
        `Amended ${dateText(slip.amendment.at)}: ${slip.amendment.reason}`.slice(
          0,
          110,
        ),
      );
    need(14 + notes.length * 14);
    y -= 16;
    p.line(left, y, right, y);
    for (const note of notes) {
      y -= 14;
      p.text(left, y, note, { size: 8, color: MUTED });
    }
  }

  // Page numbers.
  pages.forEach((page, n) =>
    page.text(
      right,
      30,
      `${monthName} payroll - page ${n + 1} of ${pages.length}`,
      { size: 7.5, color: MUTED, right: true },
    ),
  );
  return pdfPages(
    pages.map((page) => page.stream()),
    `Salary slips ${monthName}`,
  );
}
