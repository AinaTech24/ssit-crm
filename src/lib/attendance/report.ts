/**
 * The attendance report (one day or a range, one person or everyone): its columns and how a row is
 * worked out from the day's attendance entry. Pure, so it can be tested; the files are written by
 * report-files.ts.
 */

import { ATTENDANCE_STATUS_LABELS, computeAttendanceFlags, isWeekOffDow, type AttendancePolicy } from "./policy";
import { dayClosed, minutesBetween, punchesOf } from "./punches";

export const REPORT_COLUMNS = [
  { key: "code", label: "Emp code", width: 1 },
  { key: "name", label: "Name", width: 2.2 },
  { key: "department", label: "Department", width: 1.4 },
  { key: "date", label: "Date", width: 1.3 },
  { key: "shift", label: "Shift", width: 1.5 },
  { key: "in", label: "In time", width: 0.8 },
  { key: "lateIn", label: "Late in", width: 0.8 },
  { key: "earlyOut", label: "Early out", width: 0.8 },
  { key: "out", label: "Out time", width: 0.8 },
  { key: "worked", label: "Worked", width: 0.8 },
  { key: "break", label: "Break", width: 0.8 },
  { key: "overtime", label: "Over time", width: 0.8 },
  { key: "status", label: "Status", width: 1 },
  { key: "remark", label: "Remark", width: 1.8 },
  { key: "punches", label: "All punches", width: 2.6 },
  { key: "source", label: "Source", width: 1.2 },
  { key: "note", label: "Note", width: 1.6 },
] as const;

export type ReportColumn = (typeof REPORT_COLUMNS)[number]["key"];
export type ReportRow = Record<ReportColumn, string> & { flags: { present: boolean; absent: boolean; late: boolean; halfDay: boolean; noEntry: boolean } };

export type ReportEntry = {
  status: string;
  clock_in_at: string | Date | null;
  clock_out_at: string | Date | null;
  total_minutes: number | null;
  punches: unknown;
  source: string | null;
  note: string | null;
};

const SOURCE: Record<string, string> = { etimeoffice: "eTimeOffice", manual: "Manual", clock: "CRM clock", device: "Machine", auto: "Automatic" };

/** "HH:MM" in Indian time, or "--:--". */
function time(v: string | Date | null | undefined): string {
  if (!v) return "--:--";
  return new Date(Date.parse(new Date(v).toISOString()) + 330 * 60_000).toISOString().slice(11, 16);
}

/** Minutes as "HH:MM". */
export function duration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

export function buildReportRow(
  person: { code: string; name: string; department: string },
  date: string,
  entry: ReportEntry | undefined,
  policy: AttendancePolicy,
  holiday?: string,
  now: Date = new Date()
): ReportRow {
  const sessions = punchesOf(entry);
  const inAt = entry?.clock_in_at ?? null;
  const outAt = entry?.clock_out_at ?? null;
  const closed = dayClosed(date, policy.workEnd, now);
  const weekOff = isWeekOffDow(new Date(`${date}T00:00:00Z`).getUTCDay(), policy.weekOffDays);
  const status = entry?.status ?? (holiday ? "holiday" : weekOff ? "week_off" : null);
  const working = status === "present" || status === "half_day";
  const flags = computeAttendanceFlags(date, inAt, outAt, policy);
  const start = Date.parse(`${date}T${policy.workStart}:00+05:30`);
  const end = Date.parse(`${date}T${policy.workEnd}:00+05:30`);
  const late = working && flags.isLate;
  // Before the day is over an out punch may only be a break.
  const early = working && closed && flags.isEarlyOut;
  const finished = sessions.filter((s) => s.out);
  const worked = entry?.total_minutes ?? finished.reduce((n, s) => n + minutesBetween(s.in, s.out as string), 0);
  const breaks = sessions.slice(1).reduce((n, s, i) => (sessions[i].out ? n + minutesBetween(sessions[i].out as string, s.in) : n), 0);
  const remarks = [
    inAt && !outAt ? (closed ? "Missing clock out" : "In office") : null,
    !inAt && outAt ? "Clock in missing" : null,
    sessions.some((s) => s.unmatched) ? "Check punches" : null,
    sessions.some((s) => s.via === "crm") ? "CRM clock in" : null,
    sessions.some((s) => s.outVia === "crm") ? "CRM clock out" : null,
    late ? "Late" : null,
    early ? "Left early" : null,
    holiday ?? null,
  ].filter(Boolean);
  return {
    code: person.code,
    name: person.name,
    department: person.department,
    date: `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`,
    shift: `G (${policy.workStart}-${policy.workEnd})`,
    in: time(inAt),
    lateIn: duration(late && inAt ? (new Date(inAt).getTime() - start) / 60000 : 0),
    earlyOut: duration(early && outAt ? (end - new Date(outAt).getTime()) / 60000 : 0),
    out: time(outAt),
    worked: duration(worked),
    break: duration(breaks),
    overtime: duration(working && outAt ? (new Date(outAt).getTime() - end) / 60000 : 0),
    status: status ? (ATTENDANCE_STATUS_LABELS[status] ?? status) : "No entry",
    remark: remarks.join(", "),
    punches: sessions
      .map((s) => `${time(s.in)}-${s.out ? time(s.out) : closed ? "?" : "now"}${s.unmatched ? ` (also ${time(s.unmatched)})` : ""}`)
      .join(", "),
    source: entry?.source ? (SOURCE[entry.source] ?? entry.source) : "",
    note: entry?.note ?? "",
    flags: { present: working, absent: status === "absent", late, halfDay: status === "half_day", noEntry: !status },
  };
}

export function reportTotals(rows: ReportRow[]): string {
  const n = (k: keyof ReportRow["flags"]) => rows.filter((r) => r.flags[k]).length;
  return `Present: ${n("present")}   Absent: ${n("absent")}   Late in: ${n("late")}   Half day: ${n("halfDay")}${n("noEntry") ? `   No entry: ${n("noEntry")}` : ""}`;
}

/** The chosen columns in the report's own order; everything when none (or nonsense) is chosen. */
export function pickColumns(wanted: string | null | undefined): ReportColumn[] {
  const keys = new Set(String(wanted ?? "").split(","));
  const chosen = REPORT_COLUMNS.filter((c) => keys.has(c.key)).map((c) => c.key);
  return chosen.length ? chosen : REPORT_COLUMNS.map((c) => c.key);
}
