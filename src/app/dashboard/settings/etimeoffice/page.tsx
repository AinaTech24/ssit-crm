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
        <>
          <h2 className="text-lg font-semibold pt-2">Main office</h2>
          <EtimeofficeCard />
          <h2 className="text-lg font-semibold pt-4">Second office</h2>
          <p className="text-sm text-muted-foreground">
            For an office with its own punch machine and its own eTimeOffice sign-in. Add each of its people as a CRM user first, then
            match them below. Whoever is matched here takes clock in and clock out from this machine only.
          </p>
          <EtimeofficeCard office={2} />
        </>
      ) : (
        <div className="card-surface p-6 text-sm text-muted-foreground">Only the firm&apos;s owner or an admin can set this up.</div>
      )}
    </div>
  );
}
