import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import * as XLSX from "xlsx";
import { PgDialect } from "drizzle-orm/pg-core";
import { IMPORT_MAX_ROWS } from "@/lib/imports/rows";

/**
 * A stand-in for a Postgres transaction that keeps the one behaviour that matters
 * here: after a failed statement every later one is refused, unless the failure
 * happened inside a savepoint (tx.transaction), which undoes just that part.
 * A statement fails when one of its values contains BOOM (or, for folios, BADFOLIO).
 */
const db = vi.hoisted(() => ({ written: [] as string[] }));

vi.mock("@/db/client", () => ({
  withTenant: async (_tenantId: string, fn: (tx: any) => Promise<unknown>) => {
    const dialect = new PgDialect();
    let aborted = false;
    const tx: any = {
      async execute(query: any) {
        if (aborted) throw new Error("current transaction is aborted");
        const { sql, params } = dialect.sqlToQuery(query);
        const has = (marker: string) => params.some((p) => typeof p === "string" && p.includes(marker));
        const table = sql.match(/INSERT INTO (\w+)/)?.[1];
        if ((table && has("BOOM")) || (table === "folios" && has("BADFOLIO"))) {
          aborted = true;
          throw Object.assign(new Error(`Failed query: ${sql}`), { cause: new Error("rejected by database") });
        }
        if (table) db.written.push(table);
        if (/FROM users/.test(sql)) return { rows: [{ id: "u1", name: "Priya Nair", email: "priya@example.com" }] };
        if (/SELECT id FROM investors/.test(sql)) return { rows: has("NOCLIENT") ? [] : [{ id: "i1" }] };
        if (table === "amc_empanelments") return { rows: [{ was_insert: true }] };
        if (table === "transactions") return { rows: [{ id: "t1" }] };
        return { rows: [] };
      },
      async transaction(fn: (sp: any) => Promise<unknown>) {
        const mark = db.written.length;
        try {
          const out = await fn(tx);
          if (aborted) throw new Error("current transaction is aborted");
          return out;
        } catch (err) {
          db.written.length = mark;
          aborted = false;
          throw err;
        }
      },
      // Custom-field definitions: none.
      select: () => {
        const chain: any = { from: () => chain, where: () => chain, orderBy: () => chain };
        chain.then = (resolve: (rows: unknown[]) => void) => resolve([]);
        return chain;
      },
    };
    const out = await fn(tx);
    if (aborted) throw new Error("current transaction is aborted");
    return out;
  },
}));
vi.mock("@/lib/auth/session", () => ({
  requireSession: async () => ({ tenantId: "t", userId: "u", branchId: null, roles: ["owner"] }),
}));
vi.mock("@/lib/auth/rbac", () => ({ require: () => {}, requireAny: () => {}, can: () => true }));
vi.mock("@/lib/auth/license", () => ({ assertActiveLicense: async () => {} }));
vi.mock("@/lib/audit", () => ({ recordAudit: async () => {}, clientMetaFromHeaders: () => ({}) }));

type Importer = {
  name: string;
  table: string;
  parse: () => Promise<{ POST: (req: NextRequest) => Promise<Response> }>;
  commit: () => Promise<{ POST: (req: NextRequest) => Promise<Response> }>;
  /** A valid row; `tag` goes into a column that is written to the database. */
  row: (tag: string) => Record<string, string>;
};

const IMPORTERS: Importer[] = [
  {
    name: "leads",
    table: "leads",
    parse: () => import("@/app/api/leads/import/parse/route"),
    commit: () => import("@/app/api/leads/import/commit/route"),
    row: (tag) => ({ name: `Lead ${tag}` }),
  },
  {
    name: "transactions",
    table: "transactions",
    parse: () => import("@/app/api/transactions/import/parse/route"),
    commit: () => import("@/app/api/transactions/import/commit/route"),
    row: (tag) => ({ pan: "ABCDE1234F", type: "sip", amount: "5000", schemeName: `Scheme ${tag}` }),
  },
  {
    name: "AMC empanelments",
    table: "amc_empanelments",
    parse: () => import("@/app/api/amc-empanelments/import/parse/route"),
    commit: () => import("@/app/api/amc-empanelments/import/commit/route"),
    row: (tag) => ({ amcName: `Fund ${tag}` }),
  },
  {
    name: "AMC list",
    table: "amc_master",
    parse: () => import("@/app/api/amc-empanelments/catalog/import/parse/route"),
    commit: () => import("@/app/api/amc-empanelments/catalog/import/commit/route"),
    row: (tag) => ({ amcName: `Fund ${tag}` }),
  },
  {
    name: "leave applications",
    table: "leave_applications",
    parse: () => import("@/app/api/leave-applications/import/parse/route"),
    commit: () => import("@/app/api/leave-applications/import/commit/route"),
    row: (tag) => ({ employee: "Priya Nair", fromDate: "05-11-2026", reason: `Reason ${tag}` }),
  },
  {
    name: "insurance",
    table: "insurance_policies",
    parse: () => import("@/app/api/insurance/import/parse/route"),
    commit: () => import("@/app/api/insurance/import/commit/route"),
    row: (tag) => ({ clientPan: "ABCDE1234F", insurer: "Insurer", planName: `Plan ${tag}` }),
  },
];

function upload(rowCount: number): NextRequest {
  const sheet = XLSX.utils.aoa_to_sheet([["Name"], ...Array.from({ length: rowCount }, (_, i) => [`Row ${i + 1}`])]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Sheet1");
  const form = new FormData();
  form.append("file", new File([XLSX.write(book, { type: "buffer", bookType: "xlsx" })], "rows.xlsx"));
  return new NextRequest("http://localhost/parse", { method: "POST", body: form });
}

/** What the wizard posts: our field names double as the sheet headings. */
function commitRequest(rows: Record<string, string>[]): NextRequest {
  const mapping = Object.fromEntries(Object.keys(rows[0]).map((k) => [k, k]));
  return new NextRequest("http://localhost/commit", { method: "POST", body: JSON.stringify({ mapping, rows }) });
}

beforeEach(() => {
  db.written.length = 0;
});

describe.each(IMPORTERS)("$name import", ({ table, parse, commit, row }) => {
  it("hands the wizard every row of the sheet", async () => {
    const res = await (await parse()).POST(upload(1200));
    const body = await res.json();
    expect(body.total).toBe(1200);
    expect(body.rows).toHaveLength(1200);
    expect(body.rows[1199].Name).toBe("Row 1200");
  });

  it("refuses a sheet over the limit instead of cutting it short", async () => {
    const res = await (await parse()).POST(upload(IMPORT_MAX_ROWS + 1));
    expect(res.status).toBe(413);
  });

  it("accepts a full-size commit", async () => {
    const rows = Array.from({ length: IMPORT_MAX_ROWS }, (_, i) => row(String(i)));
    const res = await (await commit()).POST(commitRequest(rows));
    expect((await res.json()).inserted).toBe(IMPORT_MAX_ROWS);
  });

  it("rejects a commit over the limit", async () => {
    const rows = Array.from({ length: IMPORT_MAX_ROWS + 1 }, (_, i) => row(String(i)));
    const res = await (await commit()).POST(commitRequest(rows));
    expect(res.status).toBe(400);
    expect(db.written).toEqual([]);
  });

  it("keeps the other rows when the database rejects one, and counts it", async () => {
    const res = await (await commit()).POST(commitRequest([row("A"), row("BOOM"), row("C")]));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.inserted).toBe(2);
    expect(body.errored).toBe(1);
    // Sheet row 3: row 1 is the heading.
    expect(body.errors).toEqual([{ rowIndex: 3, error: "rejected by database" }]);
    expect(db.written).toEqual([table, table]);
  });
});

describe("rows that need a client or a folio", () => {
  it("still imports a transaction whose folio is rejected, without counting it as errored", async () => {
    const { POST } = await import("@/app/api/transactions/import/commit/route");
    const base = { pan: "ABCDE1234F", type: "sip", amount: "5000", amcCode: "AMC" };
    const res = await POST(commitRequest([{ ...base, folioNumber: "BADFOLIO" }, { ...base, folioNumber: "F2" }]));
    const body = await res.json();
    expect(body.inserted).toBe(2);
    expect(body.errored).toBe(0);
    expect(body.errors).toEqual([{ rowIndex: 2, error: "folio details not saved: rejected by database" }]);
    expect(db.written).toEqual(["transactions", "folios", "transactions"]);
  });

  it.each(["transactions", "insurance"])("%s: reports a PAN with no client and carries on", async (kind) => {
    const importer = IMPORTERS.find((i) => i.name === kind)!;
    const good = importer.row("A");
    const panKey = kind === "insurance" ? "clientPan" : "pan";
    const res = await (await importer.commit()).POST(commitRequest([{ ...good, [panKey]: "NOCLIENT" }, good]));
    const body = await res.json();
    expect(body.inserted).toBe(1);
    expect(body.errored).toBe(1);
    expect(body.errors[0].rowIndex).toBe(2);
  });
});
