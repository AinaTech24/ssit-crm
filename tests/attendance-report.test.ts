import { describe, it, expect } from "vitest";
import * as XLSX from "xlsx";
import { closeSessions, dayClosed, mergeCrmPunches, punchesOf, storedPunchesOf, summarise, type Punch } from "@/lib/attendance/punches";
import { buildReportRow, pickColumns, reportTotals, REPORT_COLUMNS } from "@/lib/attendance/report";
import { reportPdf, reportXlsx } from "@/lib/attendance/report-files";
import { DEFAULT_ATTENDANCE_POLICY } from "@/lib/attendance/policy";
import { sessionsFromPunches } from "@/lib/integrations/etimeoffice-parse";

const at = (t: string, day = "2026-11-30") => new Date(`${day}T${t}:00+05:30`).toISOString();
const policy = { ...DEFAULT_ATTENDANCE_POLICY, workStart: "09:00", workEnd: "17:00", graceMinutes: 0 };

describe("the end of a day", () => {
  it("comes five hours after office end", () => {
    expect(dayClosed("2026-11-30", "17:00", new Date(at("21:59")))).toBe(false);
    expect(dayClosed("2026-11-30", "17:00", new Date(at("22:00")))).toBe(true);
  });
  it("makes the last of an odd number of punches the clock out, keeping recorded breaks out", () => {
    const closed = closeSessions(sessionsFromPunches(["09:01", "11:19", "12:01", "12:25", "18:08"].map((t) => at(t))));
    expect(closed).toEqual([
      { in: at("09:01"), out: at("11:19") },
      { in: at("12:01"), out: at("18:08"), unmatched: at("12:25") },
    ]);
    expect(summarise(closed).totalMinutes).toBe(138 + 367);
  });
  it("counts three punches from first to last", () => {
    const closed = closeSessions(sessionsFromPunches(["09:17", "12:29", "18:08"].map((t) => at(t))));
    expect(summarise(closed).totalMinutes).toBe(8 * 60 + 51);
  });
  it("leaves a complete day, and a lone punch, as they are", () => {
    const complete = sessionsFromPunches(["09:00", "10:30", "11:00", "13:00"].map((t) => at(t)));
    expect(closeSessions(complete)).toEqual(complete);
    const lone = sessionsFromPunches([at("09:00")]);
    expect(closeSessions(lone)).toEqual(lone);
  });
});

describe("clocking in away from the office", () => {
  const crm = (from: string, to?: string): Punch => ({ in: at(from), out: to ? at(to) : null, via: "crm", ...(to ? { outVia: "crm" as const } : {}) });
  const machine = (from: string, to?: string): Punch => ({ in: at(from), out: to ? at(to) : null });

  it("starts the day at the CRM clock in when the office punch came later", () => {
    const merged = mergeCrmPunches([machine("14:00", "18:00")], [crm("09:00")]);
    expect(merged).toEqual([{ in: at("09:00"), out: at("18:00"), via: "crm" }]);
    // fetching again changes nothing
    expect(mergeCrmPunches([machine("14:00", "18:00")], merged)).toEqual(merged);
  });
  it("keeps a finished outside session separate, and a later CRM clock out", () => {
    expect(mergeCrmPunches([machine("14:00", "18:00")], [crm("09:00", "11:00")])).toHaveLength(2);
    const out = mergeCrmPunches([machine("09:00")], [{ in: at("09:00"), out: at("19:00"), outVia: "crm" }]);
    expect(out).toEqual([{ in: at("09:00"), out: at("19:00"), outVia: "crm" }]);
  });
  it("lets an earlier machine punch win and ignores days without a CRM punch", () => {
    expect(mergeCrmPunches([machine("08:50", "18:00")], [crm("10:00")])).toEqual([machine("08:50", "18:00")]);
    expect(mergeCrmPunches([machine("09:00")], [machine("09:30")])).toEqual([machine("09:00")]);
  });
  it("keeps a clock out made with no clock in as a time, and the machine's day then ends there", () => {
    const stored = storedPunchesOf({ clock_in_at: null, clock_out_at: at("19:00") });
    expect(stored).toEqual([{ in: at("19:00"), out: at("19:00"), outVia: "crm" }]);
    expect(mergeCrmPunches([machine("09:00")], stored)).toEqual([{ in: at("09:00"), out: at("19:00"), outVia: "crm" }]);
    expect(storedPunchesOf({ clock_in_at: at("09:00"), clock_out_at: at("18:00") })).toHaveLength(1);
    expect(storedPunchesOf(undefined)).toEqual([]);
  });
  it("remembers which times came from the CRM", () => {
    expect(punchesOf({ punches: [crm("09:00", "11:00")] })[0]).toMatchObject({ via: "crm", outVia: "crm" });
  });
});

describe("attendance report", () => {
  const person = { code: "0001", name: "Test One", department: "sales" };
  const entry = {
    status: "present", clock_in_at: at("09:22"), clock_out_at: at("18:30"), total_minutes: 488,
    punches: [{ in: at("09:22"), out: at("13:00") }, { in: at("13:40"), out: at("18:30") }], source: "etimeoffice", note: null,
  };
  const after = new Date(at("23:30"));

  it("works out late, break, overtime and the punch list", () => {
    const r = buildReportRow(person, "2026-11-30", entry, policy, undefined, after);
    expect([r.in, r.lateIn, r.out, r.worked, r.break, r.overtime, r.earlyOut]).toEqual(["09:22", "00:22", "18:30", "08:08", "00:40", "01:30", "00:00"]);
    expect(r.punches).toBe("09:22-13:00, 13:40-18:30");
    expect(r.remark).toBe("Late");
  });
  it("says a clock out is missing only once the day is over", () => {
    const open = { ...entry, clock_out_at: null, total_minutes: null, punches: [{ in: at("09:00"), out: null }] };
    expect(buildReportRow(person, "2026-11-30", open, policy, undefined, new Date(at("12:00"))).remark).toBe("In office, Late");
    expect(buildReportRow(person, "2026-11-30", open, policy, undefined, after).remark).toBe("Missing clock out, Late");
  });
  it("names days without an entry and totals the rest", () => {
    const rows = [
      buildReportRow(person, "2026-11-30", entry, policy, undefined, after),
      buildReportRow(person, "2026-11-30", undefined, policy, undefined, after),
      buildReportRow(person, "2026-11-29", undefined, policy, undefined, after),
    ];
    expect(rows.map((r) => r.status)).toEqual(["Present", "No entry", "Week Off"]);
    expect(reportTotals(rows)).toContain("Present: 1   Absent: 0   Late in: 1");
  });
  it("writes the chosen columns to Excel and a PDF", async () => {
    const columns = pickColumns("name,in,out");
    expect(pickColumns("")).toHaveLength(REPORT_COLUMNS.length);
    const file = { title: "Firm - Report", period: "Date: 30/11/2026", totals: "Present: 1", columns, rows: [buildReportRow(person, "2026-11-30", entry, policy, undefined, after)] };
    const sheet = XLSX.read(reportXlsx(file), { type: "buffer" }).Sheets.Attendance;
    const table = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, blankrows: false });
    expect(table[3]).toEqual(["Name", "In time", "Out time"]);
    expect(table[4]).toEqual(["Test One", "09:22", "18:30"]);
    const pdf = await reportPdf({ ...file, columns: pickColumns(""), rows: Array.from({ length: 80 }, () => file.rows[0]) });
    expect(Buffer.from(pdf.slice(0, 4)).toString()).toBe("%PDF");
  });
});
