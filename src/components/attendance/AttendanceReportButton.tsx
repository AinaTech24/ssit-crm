"use client";

/** "Download report": pick the days, the person, Excel or PDF, and which columns to include. */

import { useEffect, useState } from "react";
import { Download, X } from "lucide-react";
import { downloadFile } from "@/lib/secure-download";
import { REPORT_COLUMNS } from "@/lib/attendance/report";

const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

export function AttendanceReportButton({ from, to, employeeId = "" }: { from?: string; to?: string; employeeId?: string }) {
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState(from ?? istToday());
  const [end, setEnd] = useState(to ?? from ?? istToday());
  const [employee, setEmployee] = useState(employeeId);
  const [people, setPeople] = useState<Array<{ id: string; name: string }>>([]);
  const [columns, setColumns] = useState<string[]>(REPORT_COLUMNS.map((c) => c.key));

  useEffect(() => {
    if (!open || people.length) return;
    void fetch("/api/attendance/report?options=1")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => j && setPeople(j.people ?? []));
  }, [open, people.length]);

  function download(format: "xlsx" | "pdf") {
    const q = new URLSearchParams({ from: start, to: end, format, cols: columns.join(",") });
    if (employee) q.set("employee", employee);
    void downloadFile(`/api/attendance/report?${q.toString()}`);
  }

  const today = istToday();
  const valid = !!start && !!end && start <= end && columns.length > 0;

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="btn-secondary text-xs">
        <Download className="size-3.5" /> Download report
      </button>
      {open && (
        <div className="fixed inset-0 z-50 grid place-items-center overflow-y-auto bg-black/40 p-4" onMouseDown={() => setOpen(false)}>
          <div className="w-full max-w-lg rounded-lg border bg-card p-4 shadow-xl space-y-3 text-left" onMouseDown={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">Attendance report</h2>
              <button type="button" onClick={() => setOpen(false)} className="text-muted-foreground hover:text-foreground" aria-label="Close">
                <X className="size-4" />
              </button>
            </div>
            <div className="flex gap-2">
              <button type="button" className="btn-ghost text-xs" onClick={() => { setStart(today); setEnd(today); }}>
                Today
              </button>
              <button type="button" className="btn-ghost text-xs" onClick={() => { setStart(`${today.slice(0, 7)}-01`); setEnd(today); }}>
                This month
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[11px] text-muted-foreground">From</span>
                <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className="input-base w-full" />
              </label>
              <label className="block">
                <span className="text-[11px] text-muted-foreground">To</span>
                <input type="date" value={end} onChange={(e) => setEnd(e.target.value)} className="input-base w-full" />
              </label>
            </div>
            <label className="block">
              <span className="text-[11px] text-muted-foreground">Employee</span>
              <select value={employee} onChange={(e) => setEmployee(e.target.value)} className="input-base w-full">
                <option value="">Everyone I can see</option>
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <div>
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-muted-foreground">Columns</span>
                <button
                  type="button"
                  className="text-[11px] text-primary hover:underline"
                  onClick={() => setColumns(columns.length === REPORT_COLUMNS.length ? [] : REPORT_COLUMNS.map((c) => c.key))}
                >
                  {columns.length === REPORT_COLUMNS.length ? "Clear all" : "Select all"}
                </button>
              </div>
              <div className="mt-1 grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                {REPORT_COLUMNS.map((c) => (
                  <label key={c.key} className="flex items-center gap-1.5 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      className="size-3.5 rounded"
                      checked={columns.includes(c.key)}
                      onChange={(e) => setColumns((cur) => (e.target.checked ? [...cur, c.key] : cur.filter((k) => k !== c.key)))}
                    />
                    {c.label}
                  </label>
                ))}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" disabled={!valid} onClick={() => download("xlsx")} className="btn-primary text-xs">
                <Download className="size-3.5" /> Excel
              </button>
              <button type="button" disabled={!valid} onClick={() => download("pdf")} className="btn-primary text-xs">
                <Download className="size-3.5" /> PDF
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
