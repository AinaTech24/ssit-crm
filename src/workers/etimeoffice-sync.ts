/**
 * Every few minutes, bring each connected firm's punch times from eTimeOffice into Attendance
 * (yesterday and today). One firm failing never stops the others; the reason is kept on its settings page.
 */

import { sql } from "drizzle-orm";
import { withSystem } from "@/db/client";
import { syncEtimeoffice } from "@/lib/integrations/etimeoffice";

async function connectedTenants(): Promise<string[]> {
  return withSystem(async (tx) => {
    const r = await tx.execute(sql`
      SELECT ti.tenant_id AS id FROM tenant_integrations ti
        JOIN tenants t ON t.id = ti.tenant_id AND t.status IN ('active', 'trial')
       WHERE ti.provider = 'etimeoffice' AND ti.user_id IS NULL AND ti.is_active
    `);
    return (r.rows as Array<{ id: string }>).map((x) => String(x.id));
  });
}

export async function runEtimeofficeSync(): Promise<void> {
  for (const tenantId of await connectedTenants()) {
    try {
      const r = await syncEtimeoffice(tenantId);
      if (r.updated) console.log(`[etimeoffice] tenant=${tenantId} updated=${r.updated} unmatched=${r.unmatched.length}`);
    } catch (err) {
      console.error(`[etimeoffice] tenant=${tenantId} failed:`, (err as Error).message);
    }
  }
}

export function startEtimeofficeSyncWorker(): () => void {
  const interval = Number(process.env.ETIMEOFFICE_SYNC_INTERVAL_MS ?? 5 * 60_000);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runEtimeofficeSync();
    } catch (err) {
      console.error("[etimeoffice] tick failed:", (err as Error).message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, interval);
  timer.unref?.();
  void tick();
  console.log(`[etimeoffice] armed - every ${Math.round(interval / 60000)} min`);
  return () => clearInterval(timer);
}
