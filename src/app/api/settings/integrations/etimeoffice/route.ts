import { handleApiError } from "@/lib/api/error-handler";
/**
 * The firm's eTimeOffice (attendance) connection - owner / admin.
 *
 *   GET    - status, the employee matching table (never the password)
 *   PUT    - save the sign-in; it is tried against eTimeOffice first and only a working one is kept
 *   PATCH  - save which CRM user each employee code belongs to, and the clock-button switch
 *   POST   - fetch attendance now: yesterday and today, or a chosen range of up to 31 days
 *   DELETE - disconnect (attendance already brought in stays)
 *
 * Add ?office=2 for the second office, which has its own punch machine and eTimeOffice sign-in.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { withTenant } from "@/db/client";
import { requireSession } from "@/lib/auth/session";
import { require as requireCap } from "@/lib/auth/rbac";
import { recordAudit, clientMetaFromHeaders } from "@/lib/audit";
import { istDay } from "@/lib/dates/ist";
import {
  ETIME_MAX_DAYS,
  disconnectEtime,
  etimeStatusView,
  fetchInOut,
  getEtimeConfig,
  loadPeople,
  saveEtimeConfig,
  syncEtimeoffice,
} from "@/lib/integrations/etimeoffice";
import { codeKey, peopleFor, resolveUser, type EtimeProvider } from "@/lib/integrations/etimeoffice-parse";

export const dynamic = "force-dynamic";

const providerOf = (req: NextRequest): EtimeProvider => (req.nextUrl.searchParams.get("office") === "2" ? "etimeoffice_2" : "etimeoffice");

async function admin() {
  const session = await requireSession();
  requireCap(session.roles, "settings.users", session.permissions);
  return session;
}

export async function GET(req: NextRequest) {
  try {
    const session = await admin();
    return NextResponse.json(await withTenant(session.tenantId, (tx) => etimeStatusView(tx, session.tenantId, providerOf(req))));
  } catch (err) {
    return handleApiError(err);
  }
}

const Credentials = z.object({
  corporateId: z.string().trim().min(2).max(100),
  username: z.string().trim().min(1).max(100),
  /** Leave empty to keep the saved password. */
  password: z.string().max(200).optional(),
  allowCrmClock: z.boolean(),
});

export async function PUT(req: NextRequest) {
  try {
    const session = await requireSession();
    requireCap(session.roles, "settings.users", session.permissions);
    const parsed = Credentials.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: "Enter the Corporate ID, username and password." }, { status: 400 });
    const provider = providerOf(req);
    const old = await withTenant(session.tenantId, (tx) => getEtimeConfig(tx, session.tenantId, provider));
    const password = parsed.data.password || old?.password || "";
    if (!password) return NextResponse.json({ error: "Enter the password." }, { status: 400 });
    const credentials = { corporateId: parsed.data.corporateId, username: parsed.data.username, password };

    let employees: Array<{ code: string; name: string }>;
    try {
      const today = istDay();
      employees = (await fetchInOut(credentials, today, today)).map((d) => ({ code: d.code, name: d.name }));
    } catch (e) {
      return NextResponse.json({ error: (e as Error).message }, { status: 400 });
    }

    await withTenant(session.tenantId, async (tx) => {
      await saveEtimeConfig(tx, session.tenantId, {
        ...credentials,
        map: old?.map ?? {},
        allowCrmClock: parsed.data.allowCrmClock,
        employees: employees.length ? employees : old?.employees,
        lastSyncAt: old?.lastSyncAt,
        coveredTo: old?.coveredTo,
        everyPunch: old?.everyPunch,
        lastError: null,
      }, provider);
      await recordAudit(tx, {
        tenantId: session.tenantId,
        actorUserId: session.userId,
        action: "integration.etimeoffice.credentials_saved",
        entityType: "integration",
        entityId: session.tenantId,
        after: { provider },
        ...clientMetaFromHeaders(req.headers),
      });
    });
    return NextResponse.json({ ok: true, employees: employees.length });
  } catch (err) {
    return handleApiError(err);
  }
}

const Matching = z.object({
  /** Employee code -> CRM user id, "" to ignore the code. */
  map: z.record(z.string().max(40), z.union([z.string().uuid(), z.literal("")])),
});

export async function PATCH(req: NextRequest) {
  try {
    const session = await requireSession();
    requireCap(session.roles, "settings.users", session.permissions);
    const parsed = Matching.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: "Check the matching and save again." }, { status: 400 });
    const chosen = Object.entries(parsed.data.map).map(([code, userId]) => [codeKey(code), userId] as const);
    const ids = chosen.map(([, id]) => id).filter(Boolean);
    if (new Set(ids).size !== ids.length) {
      return NextResponse.json({ error: "One CRM user is chosen for two employee codes." }, { status: 400 });
    }
    const provider = providerOf(req);
    const otherProvider: EtimeProvider = provider === "etimeoffice" ? "etimeoffice_2" : "etimeoffice";
    const saved = await withTenant(session.tenantId, async (tx) => {
      const cfg = await getEtimeConfig(tx, session.tenantId, provider);
      if (!cfg) return { missing: true as const };
      // One person, one machine: matched on both, each fetch would overwrite the other's punches.
      const other = await getEtimeConfig(tx, session.tenantId, otherProvider);
      if (other) {
        const everyone = await loadPeople(tx, session.tenantId);
        const theirs = peopleFor(otherProvider, everyone);
        const taken = new Set((other.employees ?? []).map((e) => resolveUser(e.code, other.map, theirs)).filter(Boolean));
        const clash = everyone.find((p) => ids.includes(p.id) && taken.has(p.id));
        if (clash) return { clash: clash.name };
      }
      await saveEtimeConfig(tx, session.tenantId, { ...cfg, map: { ...cfg.map, ...Object.fromEntries(chosen) } }, provider);
      await recordAudit(tx, {
        tenantId: session.tenantId,
        actorUserId: session.userId,
        action: "integration.etimeoffice.matching_saved",
        entityType: "integration",
        entityId: session.tenantId,
        after: { codes: chosen.length, provider },
        ...clientMetaFromHeaders(req.headers),
      });
      return { ok: true as const };
    });
    if ("missing" in saved) return NextResponse.json({ error: "Connect eTimeOffice first." }, { status: 400 });
    if ("clash" in saved) {
      return NextResponse.json({ error: `${saved.clash} is already matched on the other office's machine. Set that one to "Ignore this employee" first.` }, { status: 400 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Range = z.object({ from: day.optional(), to: day.optional() });

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession();
    requireCap(session.roles, "settings.users", session.permissions);
    const parsed = Range.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: "Choose valid dates." }, { status: 400 });
    const { from, to } = parsed.data;
    if (from || to) {
      const a = Date.parse(`${from ?? to}T00:00:00Z`);
      const b = Date.parse(`${to ?? from}T00:00:00Z`);
      if (!(a <= b) || (b - a) / 86_400_000 >= ETIME_MAX_DAYS) {
        return NextResponse.json({ error: `Choose up to ${ETIME_MAX_DAYS} days, with the start before the end.` }, { status: 400 });
      }
    }
    try {
      return NextResponse.json({ ok: true, ...(await syncEtimeoffice(session.tenantId, from ?? to, to ?? from, providerOf(req))) });
    } catch (e) {
      return NextResponse.json({ error: (e as Error).message }, { status: 400 });
    }
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const session = await requireSession();
    requireCap(session.roles, "settings.users", session.permissions);
    await withTenant(session.tenantId, async (tx) => {
      await disconnectEtime(tx, session.tenantId, providerOf(req));
      await recordAudit(tx, {
        tenantId: session.tenantId,
        actorUserId: session.userId,
        action: "integration.etimeoffice.disconnected",
        entityType: "integration",
        entityId: session.tenantId,
        after: { provider: providerOf(req) },
        ...clientMetaFromHeaders(req.headers),
      });
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
