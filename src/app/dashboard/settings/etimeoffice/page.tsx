import Link from "next/link";
import { ChevronLeft, Fingerprint } from "lucide-react";
import { requireSession } from "@/lib/auth/session";
import { can } from "@/lib/auth/rbac";
import { EtimeofficeCard } from "@/components/integrations/EtimeofficeCard";

export const dynamic = "force-dynamic";

/** Owner / admin only: it decides where the whole firm's attendance comes from. */
export default async function EtimeofficeSettingsPage() {
  const session = await requireSession();
  const allowed = can(session.roles, "settings.users", session.permissions);
  return (
    <div className="space-y-4 max-w-2xl">
      <Link href="/dashboard/settings" className="text-sm text-muted-foreground hover:underline flex items-center gap-1">
        <ChevronLeft className="size-4" /> Back to settings
      </Link>
      <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
        <Fingerprint className="size-5" /> eTimeOffice attendance
      </h1>
      <p className="text-sm text-muted-foreground">
        Punch in and punch out times from eTimeOffice appear in CRM Attendance for each employee. The CRM only reads from eTimeOffice.
      </p>
      {allowed ? (
        <EtimeofficeCard />
      ) : (
        <div className="card-surface p-6 text-sm text-muted-foreground">Only the firm&apos;s owner or an admin can set this up.</div>
      )}
    </div>
  );
}
