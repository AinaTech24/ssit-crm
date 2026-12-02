"use client";

/**
 * "My attendance - today": clock in and clock out from the CRM, for days spent away from the office.
 * Each can be used once a day; clock in opens again the next day.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, LogIn, LogOut } from "lucide-react";
import { fmtMinutes } from "@/lib/attendance/policy";
import { isClockedIn, punchesOf } from "@/lib/attendance/punches";

type Today = {
  clock_in_at: string | null;
  clock_out_at: string | null;
  total_minutes: number | null;
  punches?: Array<{ in: string; out: string | null }> | null;
  status: string | null;
  /** Already clocked out from the CRM today. */
  crm_out?: boolean | null;
} | null;

function hhmm(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
}

export function ClockWidget({ today, readOnly = false }: { today: Today; /** The firm takes attendance only from eTimeOffice. */ readOnly?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const sessions = punchesOf(today);
  const running = isClockedIn(sessions);
  const usedOut = !!today?.crm_out || sessions.some((s) => s.outVia === "crm");
  const canIn = !readOnly && sessions.length === 0;
  // Open to everyone, once a day, even with no clock in recorded: someone who punched in on the machine and forgot to
  // punch out (or whose punch has not reached the CRM yet) can still clock out here.
  const canOut = !readOnly && !usedOut;

  /** Best-effort browser geolocation (3s timeout); resolves null if denied. */
  function getGeo(): Promise<{ lat: number; lng: number } | null> {
    return new Promise((resolve) => {
      if (typeof navigator === "undefined" || !navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 3000, maximumAge: 60000 }
      );
    });
  }

  async function punch(action: "in" | "out") {
    const label = action === "in" ? "Clock in" : "Clock out";
    const noIn = action === "out" && sessions.length === 0;
    if (!window.confirm(`${label} now? You can do this only once today.${noIn ? " No clock in is recorded for you today yet; the time will be saved as your clock out." : ""}`)) return;
    setBusy(true);
    try {
      const geo = await getGeo();
      const res = await fetch("/api/attendance/clock", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, ...(geo ? { lat: geo.lat, lng: geo.lng } : {}) }),
      });
      if (!res.ok) { const j = await res.json().catch(() => ({})); alert(j.error ?? "Punch failed"); }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card-surface p-4 space-y-2">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-4 text-sm flex-wrap">
          <span className="font-semibold">My attendance — today</span>
          <span className="text-muted-foreground">In <b className="text-foreground tabular-nums">{hhmm(today?.clock_in_at ?? null)}</b></span>
          <span className="text-muted-foreground">Out <b className="text-foreground tabular-nums">{running ? "—" : hhmm(today?.clock_out_at ?? null)}</b></span>
          {today?.total_minutes != null && <span className="text-muted-foreground">Worked <b className="text-foreground">{fmtMinutes(today.total_minutes)}</b></span>}
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <span className="text-xs text-muted-foreground">
            {readOnly
              ? "Punch times come from eTimeOffice"
              : canIn
                ? "Away from the office? Clock in here."
                : canOut
                  ? "Forgot to clock out, or finishing away from the office? Clock out here."
                  : usedOut
                    ? "Clocked out. Clock in opens again tomorrow."
                    : "Clock in opens again tomorrow"}
          </span>
          {!readOnly && (
            <>
              <button
                onClick={() => punch("in")}
                disabled={busy || !canIn}
                title={canIn ? "Clock in (once a day)" : "You have already clocked in today"}
                className="btn-primary text-sm inline-flex items-center gap-1 disabled:opacity-40"
              >
                {busy ? <Loader2 className="size-4 animate-spin" /> : <LogIn className="size-4" />} Clock in
              </button>
              <button
                onClick={() => punch("out")}
                disabled={busy || !canOut}
                title={canOut ? "Clock out (once a day)" : "You have already clocked out today"}
                className="btn-accent text-sm inline-flex items-center gap-1 disabled:opacity-40"
              >
                {busy ? <Loader2 className="size-4 animate-spin" /> : <LogOut className="size-4" />} Clock out
              </button>
            </>
          )}
        </div>
      </div>
      {sessions.length > 1 && (
        <div className="flex flex-wrap gap-1.5 text-xs text-muted-foreground">
          {sessions.map((s, i) => (
            <span key={i} className="rounded bg-secondary px-2 py-0.5 tabular-nums">
              {hhmm(s.in)} → {s.out ? hhmm(s.out) : "now"}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
