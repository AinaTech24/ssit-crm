/**
 * A day's clock-in / clock-out sessions. The attendance row keeps a summary
 * (first in, last out, minutes over closed sessions) so everything that reads
 * clock_in_at / clock_out_at / total_minutes keeps working.
 */

export type Punch = {
  in: string;
  out: string | null;
  /** A punch inside this session that had no partner (see closeSessions). */
  unmatched?: string;
  /** "crm" when the in / out time was clocked in the CRM (away from the office), not on the machine. */
  via?: "crm";
  outVia?: "crm";
};

/** A day is over this long after office hours end; until then someone may still punch out. */
export const CLOSE_AFTER_HOURS = 5;

export function dayClosed(day: string, workEnd: string, now: Date = new Date()): boolean {
  const end = Date.parse(`${day}T${workEnd}:00+05:30`);
  return Number.isNaN(end) ? false : now.getTime() >= end + CLOSE_AFTER_HOURS * 3_600_000;
}

/**
 * For a day that is over: the last punch is the clock out. With an odd number of punches the one before
 * it has no partner, so the last session runs on to the final punch (breaks recorded earlier stay out of
 * the worked time) and that punch is kept as "unmatched" to be checked. A single punch stays open.
 */
export function closeSessions(sessions: Punch[]): Punch[] {
  const last = sessions[sessions.length - 1];
  if (!last || last.out || sessions.length < 2) return sessions;
  const before = sessions[sessions.length - 2];
  const merged: Punch = { in: before.in, out: last.in };
  if (before.via) merged.via = before.via;
  if (last.via) merged.outVia = last.via;
  if (before.out) merged.unmatched = before.out;
  return [...sessions.slice(0, -2), merged];
}

/**
 * Put what was clocked in the CRM together with the machine's sessions for the same day: the day starts
 * at the earlier of the two and ends at the later, so a punch made away from the office is not lost.
 * `stored` is what the day already holds; only its CRM-marked times are taken from it.
 */
export function mergeCrmPunches(machine: Punch[], stored: Punch[]): Punch[] {
  const own = stored.find((p) => p.via === "crm");
  const crmOut = stored.find((p) => p.outVia === "crm")?.out ?? null;
  if ((!own && !crmOut) || !machine.length) return machine;
  const t = (v: string) => Date.parse(v);
  const merged = machine.map((p) => ({ ...p }));
  if (own && t(own.in) < t(merged[0].in)) {
    // Finished before the machine's first punch: a session of its own. Otherwise the day simply starts earlier.
    if (own.out && t(own.out) < t(merged[0].in)) merged.unshift({ ...own });
    else merged[0] = { ...merged[0], in: own.in, via: "crm" };
  }
  const last = merged[merged.length - 1];
  if (crmOut && t(crmOut) > t(last.out ?? last.in)) merged[merged.length - 1] = { ...last, out: crmOut, outVia: "crm" };
  return merged;
}

type PunchRow = {
  punches?: unknown;
  clock_in_at?: string | Date | null;
  clock_out_at?: string | Date | null;
};

const iso = (v: string | Date) => new Date(v).toISOString();

/** The day's sessions, deriving one from the summary columns for rows punched before sessions existed. */
export function punchesOf(input: object | null | undefined): Punch[] {
  if (!input) return [];
  const row = input as PunchRow;
  if (Array.isArray(row.punches)) {
    return (row.punches as Punch[])
      .filter((p) => p && p.in)
      .map((p) => ({
        in: iso(p.in),
        out: p.out ? iso(p.out) : null,
        ...(p.unmatched ? { unmatched: iso(p.unmatched) } : {}),
        ...(p.via ? { via: p.via } : {}),
        ...(p.outVia ? { outVia: p.outVia } : {}),
      }));
  }
  if (row.clock_in_at) return [{ in: iso(row.clock_in_at), out: row.clock_out_at ? iso(row.clock_out_at) : null }];
  return [];
}

/**
 * The day's sessions as stored, plus a clock out made in the CRM when no clock in was recorded (forgot to punch in,
 * or the machine's punches had not arrived yet): that is kept only as a time, which the machine's punches are
 * later combined with.
 */
export function storedPunchesOf(row: (object & { clock_in_at?: string | Date | null; clock_out_at?: string | Date | null }) | null | undefined): Punch[] {
  const sessions = punchesOf(row);
  if (sessions.length || !row?.clock_out_at || row.clock_in_at) return sessions;
  const at = iso(row.clock_out_at);
  return [{ in: at, out: at, outVia: "crm" }];
}

export function minutesBetween(a: string, b: string): number {
  return Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60000));
}

/** Summary columns for a set of sessions. totalMinutes counts closed sessions only. */
export function summarise(punches: Punch[]): { clockInAt: string | null; clockOutAt: string | null; totalMinutes: number | null } {
  if (punches.length === 0) return { clockInAt: null, clockOutAt: null, totalMinutes: null };
  const closed = punches.filter((p) => p.out);
  const last = punches[punches.length - 1];
  return {
    clockInAt: punches[0].in,
    clockOutAt: last.out,
    totalMinutes: closed.length ? closed.reduce((n, p) => n + minutesBetween(p.in, p.out as string), 0) : null,
  };
}

/** True while the last session is still running. */
export function isClockedIn(punches: Punch[]): boolean {
  return punches.length > 0 && punches[punches.length - 1].out == null;
}
