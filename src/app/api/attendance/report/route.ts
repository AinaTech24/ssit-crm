import { handleApiError } from "@/lib/api/error-handler";
/**
 * Attendance report download.
 *
 *   GET /api/attendance/report?options=1                      - the people this user may report on
 *   GET /api/attendance/report?from&to&employee&format&cols   - the report, Excel (xlsx) or PDF
 *
 * Whose attendance can be downloaded is the same wall as the Attendance page: the firm for admin / back
 * office, a head's own team, otherwise only one's own.
 */

import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { withTenant } from "@/db/client";
import { requireSession } from "@/lib/auth/session";
import { resolveDataScope, dataScopeSqlViaOwnerBranch } from "@/lib/auth/data-scope";
import { loadAttendancePolicy } from "@/lib/attendance/settings";
import { buildReportRow, pickColumns, reportTotals, type ReportEntry, type ReportRow } from "@/lib/attendance/report";
import { reportPdf, reportXlsx } from "@/lib/attendance/report-files";
import { getEtimeConfig } from "@/lib/integrations/etimeoffice";
import { codeKey, resolveUser, peopleFor } from "@/lib/integrations/etimeoffice-parse";
import { istDay } from "@/lib/dates/ist";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DAYS = 62;

type Person = { id: string; name: string | null; employee_code: string | null; department: string | null };

export async function GET(req: NextRequest) {
  try {
    const session = await requireSession();
    const q = req.nextUrl.searchParams;
    const employee = q.get("employee") ?? "";
    const onlyOne = UUID.test(employee) ? employee : null;

    const people = (tx: Parameters<Parameters<typeof withTenant>[1]>[0], one: string | null) =>
      resolveDataScope(tx, session).then(async (scope) => {
        const r = await tx.execute(sql`
          SELECT u.id, u.name, u.employee_code, u.department FROM users u
           WHERE u.tenant_id = ${session.tenantId}::uuid AND u.status = 'active'
             AND ${dataScopeSqlViaOwnerBranch(scope, "u.id")}
             AND ${one ? sql`u.id = ${one}::uuid` : sql`TRUE`}
           ORDER BY u.name
        `);
        return r.rows as unknown as Person[];
      });

    if (q.get("options")) {
      const list = await withTenant(session.tenantId, (tx) => people(tx, null));
      return NextResponse.json({ people: list.map((p) => ({ id: p.id, name: p.name ?? "—" })) });
    }

    const today = istDay();
    const from = q.get("from") ?? today;
    let to = q.get("to") ?? from;
    if (!DAY.test(from) || !DAY.test(to) || from > to) return NextResponse.json({ error: "Choose valid dates, start before end." }, { status: 400 });
    if (from > today) return NextResponse.json({ error: "That period has not started yet." }, { status: 400 });
    if (to > today) to = today;
    const days: string[] = [];
    for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`) && days.length <= MAX_DAYS; t += 86_400_000) {
      days.push(new Date(t).toISOString().slice(0, 10));
    }
    if (days.length > MAX_DAYS) return NextResponse.json({ error: `Choose up to ${MAX_DAYS} days.` }, { status: 400 });

    const data = await withTenant(session.tenantId, async (tx) => {
      const list = await people(tx, onlyOne);
      if (!list.length) return null;
      const ids = sql.join(list.map((p) => sql`${p.id}::uuid`), sql`, `);
      const entries = await tx.execute(sql`
        SELECT employee_user_id, attendance_date::text AS day, status, clock_in_at, clock_out_at, total_minutes, punches, source, note
          FROM attendance
         WHERE tenant_id = ${session.tenantId}::uuid AND employee_user_id IN (${ids})
           AND attendance_date >= ${from}::date AND attendance_date <= ${to}::date
      `);
      const holidays = await tx.execute(sql`
        SELECT holiday_date::text AS day, name FROM holidays
         WHERE tenant_id = ${session.tenantId}::uuid AND holiday_date >= ${from}::date AND holiday_date <= ${to}::date
      `);
      const firm = await tx.execute(sql`SELECT display_name FROM tenants WHERE id = ${session.tenantId}::uuid`);
      return {
        list,
        entries: entries.rows as unknown as Array<ReportEntry & { employee_user_id: string; day: string }>,
        holidays: holidays.rows as Array<{ day: string; name: string }>,
        policy: await loadAttendancePolicy(tx, session.tenantId),
        etime: await getEtimeConfig(tx, session.tenantId),
        etime2: await getEtimeConfig(tx, session.tenantId, "etimeoffice_2"),
        firm: String((firm.rows[0] as { display_name?: string } | undefined)?.display_name ?? "Attendance"),
      };
    });
    if (!data) return NextResponse.json({ error: "No attendance you can report on." }, { status: 404 });

    // Employee code: the one on the user record, otherwise the one matched on the eTimeOffice page.
    const matched = new Map<string, string>();
    const crm = data.list.map((p) => ({ id: p.id, name: p.name ?? "", employeeCode: p.employee_code }));
    for (const [provider, cfg] of [["etimeoffice", data.etime], ["etimeoffice_2", data.etime2]] as const) {
      for (const e of cfg?.employees ?? []) {
        const id = resolveUser(e.code, cfg?.map ?? {}, peopleFor(provider, crm));
        if (id && codeKey(e.code)) matched.set(id, e.code);
      }
    }
    const byDay = new Map(data.entries.map((e) => [`${e.employee_user_id}|${e.day}`, e]));
    const holidayOn = new Map(data.holidays.map((h) => [h.day, h.name]));
    const rows: ReportRow[] = [];
    for (const day of days) {
      for (const p of data.list) {
        rows.push(
          buildReportRow(
            { code: p.employee_code || matched.get(p.id) || "", name: p.name ?? "—", department: String(p.department ?? "").replace(/_/g, " ") },
            day,
            byDay.get(`${p.id}|${day}`),
            data.policy,
            holidayOn.get(day)
          )
        );
      }
    }

    const show = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
    const report = {
      title: `${data.firm} - ${from === to ? "Daily attendance report" : "Attendance report"}`,
      period: `${from === to ? `Date: ${show(from)}` : `${show(from)} to ${show(to)}`}${onlyOne ? ` - ${data.list[0].name ?? ""}` : ""}`,
      totals: reportTotals(rows),
      columns: pickColumns(q.get("cols")),
      rows,
    };
    const pdf = q.get("format") === "pdf";
    const body = pdf ? await reportPdf(report) : reportXlsx(report);
    return new NextResponse(new Uint8Array(body), {
      headers: {
        "content-type": pdf ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="attendance-${from}${from === to ? "" : `-to-${to}`}.${pdf ? "pdf" : "xlsx"}"`,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
