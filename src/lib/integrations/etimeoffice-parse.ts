/**
 * eTimeOffice (TeamOffice) - the pure part: reading its answers and matching its employees to CRM users.
 * No database or network here, so it can be tested on its own.
 *
 * The in/out report gives one record per employee per day:
 *   { Empcode, Name, DateString: "dd/MM/yyyy", INTime: "HH:mm" | "--:--", OUTTime, WorkTime, BreakTime, Status }
 * Times are Indian wall-clock times.
 */

export type EtimeDay = {
  code: string;
  name: string;
  /** "YYYY-MM-DD" */
  day: string;
  /** ISO instant, or null when there is no punch. */
  inAt: string | null;
  outAt: string | null;
  /** Worked minutes once there is an out punch (breaks excluded, as eTimeOffice counts it). */
  workMinutes: number | null;
  /** Every in/out pair of the day, when the individual punches were read (see withSessions). */
  sessions?: Array<{ in: string; out: string | null }>;
};

/** One press on the machine. */
export type EtimePunch = { code: string; name: string; at: string };

/** { PunchData: [{ Empcode, PunchDate: "dd/MM/yyyy HH:mm:ss" }] } -> punches with ISO instants. */
export function parsePunches(payload: unknown): EtimePunch[] {
  const list = (payload as { PunchData?: unknown })?.PunchData;
  if (!Array.isArray(list)) return [];
  const out: EtimePunch[] = [];
  for (const r of list as Array<Record<string, unknown>>) {
    const code = String(r?.Empcode ?? "").trim();
    const m = String(r?.PunchDate ?? "").trim().match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!code || !m) continue;
    const at = new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6] ?? "00"}+05:30`);
    if (!Number.isNaN(at.getTime())) out.push({ code, name: String(r.Name ?? "").trim(), at: at.toISOString() });
  }
  return out;
}

/** A second press within this long is the same punch made twice. */
const REPEAT_MS = 2 * 60_000;

/**
 * The machine does not say whether a press is an arrival or a departure, so they alternate: 1st in,
 * 2nd out, 3rd in again, and so on. An odd number means the person is still in.
 */
export function sessionsFromPunches(times: string[]): Array<{ in: string; out: string | null }> {
  const kept: string[] = [];
  for (const t of [...times].sort()) {
    if (!kept.length || Date.parse(t) - Date.parse(kept[kept.length - 1]) >= REPEAT_MS) kept.push(t);
  }
  const sessions: Array<{ in: string; out: string | null }> = [];
  for (let i = 0; i < kept.length; i += 2) sessions.push({ in: kept[i], out: kept[i + 1] ?? null });
  return sessions;
}

const IST_MS = 330 * 60_000;
const indianDay = (iso: string) => new Date(Date.parse(iso) + IST_MS).toISOString().slice(0, 10);

/**
 * Add each day's individual punches to the in/out report: all the sessions, with the worked time summed
 * over the finished ones. A day without punch detail, or a night shift, keeps the report's in and out.
 */
export function withSessions(days: EtimeDay[], punches: EtimePunch[]): EtimeDay[] {
  const byDay = new Map<string, string[]>();
  for (const p of punches) {
    const key = `${codeKey(p.code)}|${indianDay(p.at)}`;
    const list = byDay.get(key);
    if (list) list.push(p.at);
    else byDay.set(key, [p.at]);
  }
  return days.map((d) => {
    const times = byDay.get(`${codeKey(d.code)}|${d.day}`);
    if (!times || (d.outAt && indianDay(d.outAt) !== d.day)) return d;
    const sessions = sessionsFromPunches(times);
    const closed = sessions.filter((s) => s.out);
    return {
      ...d,
      sessions,
      inAt: sessions[0].in,
      outAt: sessions[sessions.length - 1].out,
      workMinutes: closed.length ? closed.reduce((n, s) => n + Math.round((Date.parse(s.out as string) - Date.parse(s.in)) / 60000), 0) : null,
    };
  });
}

/** "HH:mm" -> minutes, or null for "--:--" and anything else unreadable. */
function clockMinutes(v: unknown): number | null {
  const m = String(v ?? "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return min < 60 ? h * 60 + min : null;
}

function instant(day: string, minutes: number): Date {
  const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
  const mm = String(minutes % 60).padStart(2, "0");
  return new Date(`${day}T${hh}:${mm}:00+05:30`);
}

export function parseInOut(payload: unknown): EtimeDay[] {
  const list = (payload as { InOutPunchData?: unknown })?.InOutPunchData;
  if (!Array.isArray(list)) return [];
  const out: EtimeDay[] = [];
  for (const r of list as Array<Record<string, unknown>>) {
    const code = String(r?.Empcode ?? "").trim();
    const d = String(r?.DateString ?? "").trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!code || !d) continue;
    const day = `${d[3]}-${d[2]}-${d[1]}`;
    const inMin = clockMinutes(r.INTime);
    const outMin = clockMinutes(r.OUTTime);
    const inDate = inMin != null && inMin < 24 * 60 ? instant(day, inMin) : null;
    let outDate = inDate && outMin != null && outMin < 24 * 60 ? instant(day, outMin) : null;
    // An out time earlier than the in time belongs to the next morning (night shift).
    if (inDate && outDate && outDate < inDate) outDate = new Date(outDate.getTime() + 86_400_000);
    // A single punch is sometimes reported as both in and out.
    if (inDate && outDate && outDate.getTime() === inDate.getTime()) outDate = null;
    const worked = clockMinutes(r.WorkTime);
    out.push({
      code,
      name: String(r.Name ?? "").trim(),
      day,
      inAt: inDate ? inDate.toISOString() : null,
      outAt: outDate ? outDate.toISOString() : null,
      workMinutes: inDate && outDate ? (worked ? worked : Math.round((outDate.getTime() - inDate.getTime()) / 60000)) : null,
    });
  }
  return out;
}

/** The sign-in header eTimeOffice expects: Basic base64("CorporateID:Username:Password:True"). */
export function etimeAuthHeader(c: { corporateId: string; username: string; password: string }): string {
  return `Basic ${Buffer.from(`${c.corporateId}:${c.username}:${c.password}:True`, "utf8").toString("base64")}`;
}

/**
 * Where an ordinary fetch starts: yesterday - or further back, to the last day already brought in, when the
 * CRM or eTimeOffice was out of reach for a while. Never more than `maxDays` days including today.
 */
export function catchUpFrom(today: string, coveredTo: string | undefined, maxDays: number): string {
  const back = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
  const yesterday = back(1);
  if (!coveredTo || coveredTo >= today) return yesterday;
  // one day before the last covered one, whose out punches may have arrived afterwards
  const from = new Date(Date.parse(`${coveredTo}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const earliest = back(maxDays - 1);
  return from < earliest ? earliest : from < yesterday ? from : yesterday;
}

/** "0007", "7" and " 7 " are the same employee code. */
export function codeKey(code: string | null | undefined): string {
  const s = String(code ?? "").trim().toLowerCase();
  return s.replace(/^0+(?=.)/, "");
}

export type CrmPerson = { id: string; name: string; employeeCode: string | null };

/** The main office's connection, and a second office with its own punch machine and sign-in. */
export type EtimeProvider = "etimeoffice" | "etimeoffice_2";

/**
 * The second office numbers its employees on its own, so its codes can repeat the main office's. There a
 * code is never matched by the user's Employee Code - only by what was chosen on its settings card.
 */
export function peopleFor(provider: EtimeProvider, people: CrmPerson[]): CrmPerson[] {
  return provider === "etimeoffice" ? people : people.map((p) => ({ ...p, employeeCode: null }));
}

/**
 * Whoever is matched on the second office's machine takes attendance from THAT machine only, so the main
 * office's machine never writes their day - not by a chosen match and not by Employee Code.
 */
export function mainOfficePeople(people: CrmPerson[], secondOfficeMap: Record<string, string> | undefined): CrmPerson[] {
  const claimed = new Set(Object.values(secondOfficeMap ?? {}).filter(Boolean));
  return claimed.size ? people.filter((p) => !claimed.has(p.id)) : people;
}

/**
 * Which CRM user an eTimeOffice code belongs to: what was chosen on the settings page (an empty choice
 * means "ignore"), otherwise the user whose Employee Code is the same.
 */
export function resolveUser(code: string, map: Record<string, string>, people: CrmPerson[]): string | null {
  const key = codeKey(code);
  if (Object.prototype.hasOwnProperty.call(map, key)) return map[key] && people.some((p) => p.id === map[key]) ? map[key] : null;
  const hits = people.filter((p) => p.employeeCode && codeKey(p.employeeCode) === key);
  return hits.length === 1 ? hits[0].id : null;
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** A likely user for a name, offered on the settings page for the admin to confirm. Null when unsure. */
export function suggestUser(name: string, people: CrmPerson[]): string | null {
  const want = words(name);
  if (!want.length) return null;
  const only = (hits: CrmPerson[]) => (hits.length === 1 ? hits[0].id : null);
  const exact = people.filter((p) => words(p.name).join(" ") === want.join(" "));
  if (exact.length) return only(exact);
  // Every word of the machine's name appears in the user's name ("RAVI" -> "Ravi Kumar").
  return only(people.filter((p) => {
    const have = words(p.name);
    return want.every((w) => have.includes(w));
  }));
}
