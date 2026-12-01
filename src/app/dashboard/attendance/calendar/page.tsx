import Link from "next/link";
import { sql } from "drizzle-orm";
import { ArrowLeft, CalendarDays, Grid3x3 } from "lucide-react";
import { withTenant } from "@/db/client";
import { requireSession } from "@/lib/auth/session";
import { can } from "@/lib/auth/rbac";
import {
  ATTENDANCE_STATUS_LABELS,
  ATTENDANCE_STATUS_TONE,
  ATTENDANCE_STATUS_SHORT,
  computeAttendanceFlags,
  fmtMinutes,
  minutesBetween,
  type AttendancePolicy,
} from "@/lib/attendance/policy";
import { loadAttendancePolicy } from "@/lib/attendance/settings";
import { punchesOf } from "@/lib/attendance/punches";
import { istDay } from "@/lib/dates/ist";
import { AttendanceReportButton } from "@/components/attendance/AttendanceReportButton";
import { AttendanceEmployeeSelect } from "@/components/attendance/AttendanceEmployeeSelect";

export const dynamic = "force-dynamic";

/**
 * Attendance month calendar — one employee's month laid out on a date grid,
 * the way the meetings and tasks calendars lay out their feeds.
 *
 * Deliberately NOT InteractiveCalendar: that component's item model is a list
 * of dated events with a fixed `kind` union, whereas attendance is exactly one
 * *state* per day (present / absent / leave / holiday / week-off). Rendering it
 * as events would lose the "every day has a status" property that makes the
 * month readable at a glance, so this is its own (much smaller) grid.
 *
 * The existing /dashboard/attendance/grid stays: that is the whole TEAM across
 * a month (one row per employee); this is one PERSON across a month with real
 * weekday alignment, holiday names and clock times.
 */

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** One attendance day. Shapes the raw `tx.execute` result. */
type DayRow = {
  attendance_date: string;
  status: string;
  clock_in_at: string | null;
  clock_out_at: string | null;
  total_minutes: number | null;
  punches: unknown;
  source: string | null;
  note: string | null;
};

const SOURCE_NAME: Record<string, string> = {
  etimeoffice: "eTimeOffice",
  manual: "Marked by hand",
  clock: "CRM clock",
  device: "Attendance machine",
  auto: "Automatic",
};

/** Everything one day says about its punches. */
function dayDetail(date: string, row: DayRow | undefined, policy: AttendancePolicy, isToday: boolean) {
  const inAt = hhmm(row?.clock_in_at);
  const outAt = hhmm(row?.clock_out_at);
  const sessions = punchesOf(row);
  let worked = row?.total_minutes ?? null;
  if (worked == null && row?.clock_in_at && row.clock_out_at) worked = minutesBetween(new Date(row.clock_in_at), new Date(row.clock_out_at));
  // Still in today: finished sessions plus the running one, so breaks are not counted.
  const open = isToday ? sessions.find((p) => !p.out) : undefined;
  const soFar = open
    ? sessions.reduce((n, p) => n + minutesBetween(new Date(p.in), p.out ? new Date(p.out) : new Date()), 0)
    : null;
  const flags = computeAttendanceFlags(date, row?.clock_in_at, row?.clock_out_at, policy);
  return { inAt, outAt, sessions, worked, soFar, flags };
}

type HolidayRow = { holiday_date: string; name: string };
type EmployeeRow = { id: string; name: string | null };

function hhmm(v: string | null | undefined): string | null {
  if (!v) return null;
  return new Date(v).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });
}

export default async function AttendanceCalendarPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const session = await requireSession();
  const sp = await searchParams;
  const today = istDay();
  const current = today.slice(0, 7);
  const month = sp.month && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : current;
  const [y, m] = month.split("-").map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  const monthStart = `${month}-01`;
  const monthEnd = `${shiftMonth(month, 1)}-01`;
  const monthLabel = new Date(y, m - 1, 1).toLocaleDateString("en-IN", { month: "long", year: "numeric" });

  // Only managers may look at another employee's month; everyone else is pinned
  // to their own row regardless of what ?employee= says.
  const isManager = can(session.roles, "attendance.manage.all", session.permissions);
  // Managing attendance (even a whole branch's) is not a reason to see the
  // firm-wide grid — that is its own, owner-grade permission.
  const canSeeGrid = can(session.roles, "attendance.grid.view", session.permissions);
  const requested = sp.employee && /^[0-9a-f-]{36}$/i.test(sp.employee) ? sp.employee : null;
  const employeeId = isManager && requested ? requested : session.userId;

  const data = await withTenant(session.tenantId, async (tx) => {
    const rows = await tx.execute(sql`
      SELECT attendance_date, status, clock_in_at, clock_out_at, total_minutes, punches, source, note
      FROM attendance
      WHERE tenant_id = ${session.tenantId}::uuid
        AND employee_user_id = ${employeeId}::uuid
        AND attendance_date >= ${monthStart}::date AND attendance_date < ${monthEnd}::date
    `);
    const hol = await tx.execute(sql`
      SELECT holiday_date, name FROM holidays
      WHERE tenant_id = ${session.tenantId}::uuid
        AND holiday_date >= ${monthStart}::date AND holiday_date < ${monthEnd}::date
    `);
    const emp = isManager
      ? await tx.execute(sql`
          SELECT id, name FROM users
          WHERE tenant_id = ${session.tenantId}::uuid AND status = 'active'
          ORDER BY name
        `)
      : { rows: [] };
    const whoRes = await tx.execute(sql`
      SELECT name FROM users
      WHERE tenant_id = ${session.tenantId}::uuid AND id = ${employeeId}::uuid
      LIMIT 1
    `);
    const todayRow = await tx.execute(sql`
      SELECT attendance_date, status, clock_in_at, clock_out_at, total_minutes, punches, source, note
      FROM attendance
      WHERE tenant_id = ${session.tenantId}::uuid AND employee_user_id = ${employeeId}::uuid AND attendance_date = ${today}::date
    `);
    return {
      policy: await loadAttendancePolicy(tx, session.tenantId),
      today: todayRow.rows[0] as unknown as DayRow | undefined,
      rows: rows.rows as unknown as DayRow[],
      holidays: hol.rows as unknown as HolidayRow[],
      employees: emp.rows as unknown as EmployeeRow[],
      who: (whoRes.rows[0] as { name?: string } | undefined) ?? null,
    };
  });

  // byDay[1..31] — the attendance row and the holiday name for that date.
  const byDay: Record<number, DayRow> = {};
  for (const r of data.rows) byDay[Number(String(r.attendance_date).slice(8, 10))] = r;
  const holidayByDay: Record<number, string> = {};
  for (const h of data.holidays) holidayByDay[Number(String(h.holiday_date).slice(8, 10))] = h.name;

  // Monday-first leading blanks: getDay() is 0=Sun, so a month starting on a
  // Sunday needs six blanks, not none.
  const firstDow = new Date(y, m - 1, 1).getDay();
  const lead = (firstDow + 6) % 7;
  const cells: (number | null)[] = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ];
  while (cells.length % 7 !== 0) cells.push(null);

  const totals: Record<string, number> = {
    present: 0,
    absent: 0,
    half_day: 0,
    week_off: 0,
    holiday: 0,
    on_leave: 0,
  };
  for (const r of data.rows) if (r.status in totals) totals[r.status] += 1;

  const todayDay = month === current ? Number(today.slice(8, 10)) : -1;
  const now = dayDetail(today, data.today, data.policy, true);
  const todayLabel = new Date(`${today}T00:00:00+05:30`).toLocaleDateString("en-IN", {
    weekday: "long", day: "numeric", month: "long", timeZone: "Asia/Kolkata",
  });
  const monthHref = (mo: string) => {
    const params = new URLSearchParams({ month: mo });
    if (employeeId !== session.userId) params.set("employee", employeeId);
    return `/dashboard/attendance/calendar?${params.toString()}`;
  };

  return (
    <div className="space-y-6 max-w-5xl">
      <Link
        href="/dashboard/attendance"
        className="text-sm text-muted-foreground hover:underline hover:text-foreground inline-flex items-center gap-1 transition-colors"
      >
        <ArrowLeft className="size-4" /> Back to attendance
      </Link>

      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
            <CalendarDays className="size-6 text-brand-cyan" /> Attendance calendar
          </h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            {data.who?.name ?? "You"} · {monthLabel} · {totals.present + totals.half_day} present ·{" "}
            {totals.on_leave} on leave · {totals.absent} absent
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {isManager && data.employees.length > 0 && (
            <AttendanceEmployeeSelect
              value={employeeId}
              month={month}
              selfId={session.userId}
              options={data.employees.map((e) => ({ value: String(e.id), label: e.name ?? "—" }))}
            />
          )}
          <Link href={monthHref(shiftMonth(month, -1))} className="rounded-md border px-2.5 py-1.5 text-sm hover:bg-accent">
            ← {new Date(y, m - 2, 1).toLocaleDateString("en-IN", { month: "short" })}
          </Link>
          <div className="text-sm font-medium min-w-[140px] text-center">{monthLabel}</div>
          <Link href={monthHref(shiftMonth(month, 1))} className="rounded-md border px-2.5 py-1.5 text-sm hover:bg-accent">
            {new Date(y, m, 1).toLocaleDateString("en-IN", { month: "short" })} →
          </Link>
          <AttendanceReportButton
            from={monthStart}
            to={`${month}-${String(daysInMonth).padStart(2, "0")}`}
            employeeId={employeeId}
          />
          {canSeeGrid && (
            <Link href="/dashboard/attendance/grid" className="btn-secondary text-xs">
              <Grid3x3 className="size-3.5" /> Monthly grid
            </Link>
          )}
        </div>
      </div>

      <div className="card-surface p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h2 className="font-semibold">Today · {todayLabel}</h2>
          <div className="flex items-center gap-2 text-xs">
            {data.today?.source && now.inAt && <span className="text-muted-foreground">{SOURCE_NAME[data.today.source] ?? data.today.source}</span>}
            {data.today?.status && (
              <span className={`rounded px-1.5 py-0.5 ${ATTENDANCE_STATUS_TONE[data.today.status] ?? ""}`}>
                {data.today.status === "absent" && !now.inAt ? "No punch yet" : (ATTENDANCE_STATUS_LABELS[data.today.status] ?? data.today.status)}
              </span>
            )}
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <TodayStat label="Clock in" value={now.inAt ?? "—"} note={now.flags.isLate ? `Late by ${fmtMinutes(now.flags.lateMinutes)}` : undefined} />
          <TodayStat
            label="Clock out"
            value={now.outAt ?? "—"}
            note={!now.outAt && now.inAt ? "Not clocked out yet" : now.flags.isEarlyOut ? `Early by ${fmtMinutes(now.flags.earlyMinutes)}` : undefined}
          />
          <TodayStat label={now.soFar != null ? "Worked so far" : "Worked"} value={fmtMinutes(now.soFar ?? now.worked)} />
          <TodayStat label="Office hours" value={`${data.policy.workStart} – ${data.policy.workEnd}`} />
        </div>
        {now.sessions.length > 1 && (
          <div className="flex flex-wrap gap-1.5 text-xs text-muted-foreground">
            {now.sessions.map((p) => (
              <span key={p.in} className="chip bg-secondary tabular-nums">
                {hhmm(p.in)} → {hhmm(p.out) ?? "…"}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="card-surface p-4">
        <div className="grid grid-cols-7 gap-1.5 mb-1.5">
          {WEEKDAYS.map((d) => (
            <div key={d} className="text-[11px] font-semibold text-muted-foreground text-center py-1">
              {d}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-1.5">
          {cells.map((day, i) => {
            if (day === null) return <div key={`blank-${i}`} className="min-h-[118px] rounded-lg bg-muted/20" />;
            const row = byDay[day];
            const holiday = holidayByDay[day];
            // No attendance row on a holiday still reads as a holiday — the
            // auto-seed may not have run for a future/just-added date.
            const status: string | undefined = row?.status ?? (holiday ? "holiday" : undefined);
            const tone = status ? ATTENDANCE_STATUS_TONE[status] : "";
            const date = `${month}-${String(day).padStart(2, "0")}`;
            const d = dayDetail(date, row, data.policy, day === todayDay);
            const hover = [
              row?.source ? SOURCE_NAME[row.source] ?? row.source : null,
              d.sessions.length > 1 ? d.sessions.map((p) => `${hhmm(p.in)} → ${hhmm(p.out) ?? "…"}`).join(", ") : null,
              row?.note,
            ].filter(Boolean).join(" · ");
            return (
              <div
                key={day}
                className={`min-h-[118px] rounded-lg border p-1.5 flex flex-col gap-1 ${
                  day === todayDay ? "ring-2 ring-brand-cyan" : ""
                }`}
                title={hover || undefined}
              >
                <div className="flex items-center justify-between">
                  <span className={`text-xs font-semibold ${day === todayDay ? "text-brand-cyan-deep" : ""}`}>
                    {day}
                  </span>
                  {status && (
                    <span
                      className={`text-[10px] font-bold rounded px-1 ${tone}`}
                      title={ATTENDANCE_STATUS_LABELS[status] ?? status}
                    >
                      {ATTENDANCE_STATUS_SHORT[status] ?? "?"}
                    </span>
                  )}
                </div>
                {status && (
                  <span className={`text-[10px] rounded px-1 py-0.5 self-start ${tone}`}>
                    {ATTENDANCE_STATUS_LABELS[status] ?? status}
                  </span>
                )}
                {holiday && (
                  <span className="text-[10px] text-violet-700 dark:text-violet-300 leading-tight line-clamp-2">
                    {holiday}
                  </span>
                )}
                {(d.inAt || d.outAt) && (
                  <dl className="text-[10px] tabular-nums mt-auto space-y-0.5">
                    <div className="flex justify-between gap-1">
                      <dt className="text-muted-foreground">In</dt>
                      <dd className={d.flags.isLate ? "font-semibold text-destructive" : "font-semibold"}>{d.inAt ?? "—"}</dd>
                    </div>
                    <div className="flex justify-between gap-1">
                      <dt className="text-muted-foreground">Out</dt>
                      <dd className={d.outAt ? (d.flags.isEarlyOut ? "font-semibold text-destructive" : "font-semibold") : "text-muted-foreground"}>
                        {d.outAt ?? (day === todayDay ? "not yet" : "missing")}
                      </dd>
                    </div>
                    {d.sessions.length > 1 && (
                      <div className="border-t pt-0.5 text-muted-foreground">
                        {d.sessions.map((p) => (
                          <div key={p.in}>
                            {hhmm(p.in)} – {hhmm(p.out) ?? "…"}
                          </div>
                        ))}
                      </div>
                    )}
                    {d.sessions.some((p) => p.unmatched) && <div className="text-destructive">Check punches</div>}
                    {(d.worked != null || d.soFar != null) && (
                      <div className="flex justify-between gap-1">
                        <dt className="text-muted-foreground">{d.soFar != null ? "So far" : "Worked"}</dt>
                        <dd>{fmtMinutes(d.soFar ?? d.worked)}</dd>
                      </div>
                    )}
                  </dl>
                )}
              </div>
            );
          })}
        </div>

        <p className="text-[11px] text-muted-foreground mt-3">Times in red are late arrivals or early departures against the office hours.</p>
        <div className="flex flex-wrap items-center gap-2 mt-2 pt-3 border-t">
          {Object.entries(ATTENDANCE_STATUS_LABELS).map(([k, label]) => (
            <span key={k} className={`text-[11px] rounded px-1.5 py-0.5 ${ATTENDANCE_STATUS_TONE[k]}`}>
              {label} · {totals[k] ?? 0}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

function TodayStat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-lg border bg-background/60 p-3">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="text-xl font-bold tabular-nums">{value}</div>
      {note && <div className="text-[11px] text-destructive">{note}</div>}
    </div>
  );
}
