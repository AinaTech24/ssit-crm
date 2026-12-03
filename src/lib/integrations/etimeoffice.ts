/**
 * eTimeOffice (TeamOffice) attendance - the firm's punching system feeds CRM Attendance.
 *
 * Up to two firm-wide connections, each stored encrypted in tenant_integrations: the main office
 * (provider "etimeoffice") and a second office with its own machine and sign-in ("etimeoffice_2"). The worker
 * asks eTimeOffice for in/out times every few minutes and writes them onto the day's attendance row.
 * It only reads from eTimeOffice; nothing is sent back to it.
 *
 * Which entry wins on the CRM side: times from eTimeOffice replace the automatic daily entry and are
 * combined with anything clocked in the CRM that day (the earlier start, the later end); an entry someone
 * set by hand (source "manual", which includes approved corrections) is never overwritten.
 */

import { and, eq, isNull, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/client";
import { tenantIntegrations } from "@/db/schema/tenant_integrations";
import { decrypt, encrypt } from "@/lib/crypto";
import { istDay } from "@/lib/dates/ist";
import { closeSessions, dayClosed, mergeCrmPunches, storedPunchesOf, summarise } from "@/lib/attendance/punches";
import { loadAttendancePolicy } from "@/lib/attendance/settings";
import {
  catchUpFrom,
  codeKey,
  mainOfficePeople,
  peopleFor,
  etimeAuthHeader,
  parseInOut,
  parsePunches,
  resolveUser,
  suggestUser,
  withSessions,
  type CrmPerson,
  type EtimeDay,
  type EtimeProvider,
  type EtimePunch,
} from "./etimeoffice-parse";

const BASE_URL = "https://api.etimeoffice.com/api";
export const ETIME_MAX_DAYS = 31;

export interface EtimeConfig {
  corporateId: string;
  username: string;
  password: string;
  /** Employee code (see codeKey) -> CRM user id, or "" to ignore that code. */
  map: Record<string, string>;
  /** Staff may also clock in / out in the CRM when away from the office. Unset means yes. */
  allowCrmClock?: boolean;
  /** Employees seen in the latest answers, for the matching table. */
  employees?: Array<{ code: string; name: string }>;
  lastSyncAt?: string;
  /** The latest day an ordinary fetch has reached; the next one starts from here. */
  coveredTo?: string;
  /** Whether the last fetch could read every single punch, or only each day's first in and last out. */
  everyPunch?: boolean;
  lastError?: string | null;
}

const row = (tenantId: string, provider: EtimeProvider) =>
  and(eq(tenantIntegrations.tenantId, tenantId), isNull(tenantIntegrations.userId), eq(tenantIntegrations.provider, provider));

export async function getEtimeConfig(tx: Tx, tenantId: string, provider: EtimeProvider = "etimeoffice"): Promise<EtimeConfig | null> {
  const [r] = await tx.select().from(tenantIntegrations).where(and(row(tenantId, provider), eq(tenantIntegrations.isActive, true))).limit(1);
  if (!r) return null;
  try {
    return JSON.parse(decrypt(r.encryptedConfig)) as EtimeConfig;
  } catch {
    return null;
  }
}

export async function saveEtimeConfig(tx: Tx, tenantId: string, config: EtimeConfig, provider: EtimeProvider = "etimeoffice"): Promise<void> {
  const encryptedConfig = encrypt(JSON.stringify(config));
  const [existing] = await tx.select({ id: tenantIntegrations.id }).from(tenantIntegrations).where(row(tenantId, provider)).limit(1);
  if (existing) {
    await tx.update(tenantIntegrations).set({ encryptedConfig, isActive: true, updatedAt: new Date() }).where(eq(tenantIntegrations.id, existing.id));
    return;
  }
  await tx.insert(tenantIntegrations).values({ tenantId, userId: null, provider, encryptedConfig, isActive: true });
}

export async function disconnectEtime(tx: Tx, tenantId: string, provider: EtimeProvider = "etimeoffice"): Promise<void> {
  await tx.update(tenantIntegrations).set({ isActive: false, updatedAt: new Date() }).where(row(tenantId, provider));
}

/** True when the firm takes attendance only from eTimeOffice. Never breaks a page: unreadable means no. */
export async function clockButtonsOff(tx: Tx, tenantId: string): Promise<boolean> {
  return (await getEtimeConfig(tx, tenantId))?.allowCrmClock === false;
}

const dmy = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;

/** One read request to eTimeOffice. */
async function request(cfg: Pick<EtimeConfig, "corporateId" | "username" | "password">, path: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/${path}`, { headers: { authorization: etimeAuthHeader(cfg), accept: "application/json" }, signal: AbortSignal.timeout(25_000), cache: "no-store" });
  } catch {
    throw new Error("Could not reach eTimeOffice. Try again in a few minutes.");
  }
  if (!res.ok) {
    // Their server answers a sign-in it does not accept with 401 or a bare 500.
    throw new Error(`eTimeOffice refused the request (HTTP ${res.status}). Check the Corporate ID, username and password.`);
  }
  const body = (await res.json().catch(() => null)) as { Error?: boolean; Msg?: string } | null;
  if (!body) throw new Error("eTimeOffice sent an answer the CRM could not read.");
  if (body.Error !== false) throw new Error(`eTimeOffice: ${body.Msg || "the request was not accepted"}`);
  return body;
}

/** In/out times for a range of days ("YYYY-MM-DD"), straight from eTimeOffice. */
export async function fetchInOut(cfg: Pick<EtimeConfig, "corporateId" | "username" | "password">, from: string, to: string): Promise<EtimeDay[]> {
  return parseInOut(await request(cfg, `DownloadInOutPunchData?Empcode=ALL&FromDate=${dmy(from)}&ToDate=${dmy(to)}`));
}

/** Every single punch in a range of days. */
export async function fetchPunches(cfg: Pick<EtimeConfig, "corporateId" | "username" | "password">, from: string, to: string): Promise<EtimePunch[]> {
  return parsePunches(await request(cfg, `DownloadPunchData?Empcode=ALL&FromDate=${dmy(from)}_00:00&ToDate=${dmy(to)}_23:59`));
}

export async function loadPeople(tx: Tx, tenantId: string): Promise<CrmPerson[]> {
  const r = await tx.execute(sql`
    SELECT id, name, employee_code FROM users WHERE tenant_id = ${tenantId}::uuid AND status = 'active' ORDER BY name
  `);
  return (r.rows as Array<{ id: string; name: string | null; employee_code: string | null }>).map((u) => ({
    id: String(u.id),
    name: u.name ?? "",
    employeeCode: u.employee_code,
  }));
}

export type SyncResult = {
  /** Records with a punch that belong to a matched user. */
  matched: number;
  /** Attendance rows added or changed. */
  updated: number;
  /** Codes with a punch that no CRM user is matched to. */
  unmatched: Array<{ code: string; name: string }>;
};

async function applyDays(tx: Tx, tenantId: string, cfg: EtimeConfig, days: EtimeDay[], provider: EtimeProvider): Promise<SyncResult> {
  let people = peopleFor(provider, await loadPeople(tx, tenantId));
  if (provider === "etimeoffice") people = mainOfficePeople(people, (await getEtimeConfig(tx, tenantId, "etimeoffice_2"))?.map);
  const policy = await loadAttendancePolicy(tx, tenantId);
  const unmatched = new Map<string, { code: string; name: string }>();
  let matched = 0;
  let updated = 0;
  for (const d of days) {
    // No punch: leave the day to the CRM's own absent / leave / holiday entry.
    if (!d.inAt) continue;
    const userId = resolveUser(d.code, cfg.map, people);
    if (!userId) {
      if (cfg.map[codeKey(d.code)] !== "") unmatched.set(d.code, { code: d.code, name: d.name });
      continue;
    }
    matched++;
    // Anything clocked in the CRM that day (away from the office) is kept alongside the machine's punches.
    const stored = storedPunchesOf(
      (
        await tx.execute(sql`
          SELECT punches, clock_in_at, clock_out_at FROM attendance
           WHERE tenant_id = ${tenantId}::uuid AND employee_user_id = ${userId}::uuid AND attendance_date = ${d.day}::date
           FOR UPDATE`)
      ).rows[0]
    );
    const read = d.sessions ?? [{ in: d.inAt, out: d.outAt }];
    const withCrm = mergeCrmPunches(read, stored);
    const usedCrm = withCrm.some((s) => s.via || s.outVia);
    // Once the day is over (a few hours after office end) the last punch counts as the clock out.
    const sessions = d.sessions && dayClosed(d.day, policy.workEnd) ? closeSessions(withCrm) : withCrm;
    const punches = JSON.stringify(sessions);
    const inAt = sessions[0].in;
    const outAt = sessions[sessions.length - 1].out;
    const total = d.sessions || usedCrm ? summarise(sessions).totalMinutes : d.workMinutes;
    const r = await tx.execute(sql`
      INSERT INTO attendance (tenant_id, employee_user_id, attendance_date, status, punches, clock_in_at, clock_out_at, total_minutes, source)
      VALUES (${tenantId}::uuid, ${userId}::uuid, ${d.day}::date, 'present', ${punches}::jsonb,
              ${inAt}::timestamptz, ${outAt}::timestamptz, ${total}, 'etimeoffice')
      ON CONFLICT (tenant_id, employee_user_id, attendance_date) DO UPDATE SET
        status = 'present',
        punches = EXCLUDED.punches,
        clock_in_at = EXCLUDED.clock_in_at,
        clock_out_at = EXCLUDED.clock_out_at,
        total_minutes = EXCLUDED.total_minutes,
        source = 'etimeoffice',
        updated_at = now()
      WHERE attendance.source <> 'manual'
        -- without punch detail, never fold several recorded sessions back into one
        AND (${!!d.sessions}::boolean OR attendance.source <> 'etimeoffice'
             OR CASE WHEN jsonb_typeof(attendance.punches) = 'array' THEN jsonb_array_length(attendance.punches) ELSE 0 END <= 1)
        AND (attendance.source <> 'etimeoffice'
             OR attendance.punches IS DISTINCT FROM EXCLUDED.punches
             OR attendance.clock_in_at IS DISTINCT FROM EXCLUDED.clock_in_at
             OR attendance.clock_out_at IS DISTINCT FROM EXCLUDED.clock_out_at
             OR attendance.total_minutes IS DISTINCT FROM EXCLUDED.total_minutes)
      RETURNING id
    `);
    updated += r.rows.length;
  }
  return { matched, updated, unmatched: [...unmatched.values()] };
}

/**
 * Fetch and store a range of days (default: yesterday and today, so a late out punch or a machine that
 * uploads late is still picked up; after an outage it reaches back to the last day brought in). The network call is made outside any database transaction.
 */
export async function syncEtimeoffice(tenantId: string, from?: string, to?: string, provider: EtimeProvider = "etimeoffice"): Promise<SyncResult> {
  const today = istDay();
  const cfg = await withTenant(tenantId, (tx) => getEtimeConfig(tx, tenantId, provider));
  if (!cfg) throw new Error("eTimeOffice is not connected.");
  const ordinary = !from && !to;
  const start = from ?? catchUpFrom(today, cfg.coveredTo, ETIME_MAX_DAYS);
  const end = to ?? today;

  let days: EtimeDay[];
  let everyPunch = false;
  try {
    days = await fetchInOut(cfg, start, end);
    // The individual punches add the breaks in between. Without them the day's in and out still come through.
    try {
      const punches = await fetchPunches(cfg, start, end);
      everyPunch = punches.length > 0 || !days.some((d) => d.inAt);
      days = withSessions(days, punches);
    } catch (e) {
      console.warn("[etimeoffice] individual punches unavailable:", (e as Error).message);
    }
  } catch (err) {
    await withTenant(tenantId, async (tx) => {
      const latest = await getEtimeConfig(tx, tenantId, provider);
      if (latest) await saveEtimeConfig(tx, tenantId, { ...latest, lastError: (err as Error).message }, provider);
    });
    throw err;
  }

  return withTenant(tenantId, async (tx) => {
    // Read again: the matching may have been changed while eTimeOffice was answering.
    const latest = (await getEtimeConfig(tx, tenantId, provider)) ?? cfg;
    const result = await applyDays(tx, tenantId, latest, days, provider);
    const seen = new Map((latest.employees ?? []).map((e) => [e.code, e]));
    for (const d of days) seen.set(d.code, { code: d.code, name: d.name });
    await saveEtimeConfig(tx, tenantId, {
      ...latest,
      employees: [...seen.values()].sort((a, b) => a.code.localeCompare(b.code)),
      lastSyncAt: new Date().toISOString(),
      everyPunch,
      // A hand-picked range says nothing about the days between it and today.
      ...(ordinary ? { coveredTo: today } : {}),
      lastError: null,
    }, provider);
    return result;
  });
}

/** What the settings screen may show - never the password. */
export async function etimeStatusView(tx: Tx, tenantId: string, provider: EtimeProvider = "etimeoffice") {
  const cfg = await getEtimeConfig(tx, tenantId, provider);
  if (!cfg) return { connected: false as const };
  const everyone = await loadPeople(tx, tenantId);
  const people = peopleFor(provider, everyone);
  return {
    connected: true as const,
    corporateId: cfg.corporateId,
    username: cfg.username,
    allowCrmClock: cfg.allowCrmClock ?? true,
    lastSyncAt: cfg.lastSyncAt ?? null,
    everyPunch: cfg.everyPunch ?? null,
    lastError: cfg.lastError ?? null,
    users: people.map((p) => ({ id: p.id, name: p.name })),
    employees: (cfg.employees ?? []).map((e) => {
      const userId = resolveUser(e.code, cfg.map, people);
      return {
        ...e,
        userId,
        ignored: cfg.map[codeKey(e.code)] === "",
        suggestedUserId: userId ? null : suggestUser(e.name, people),
      };
    }),
  };
}
