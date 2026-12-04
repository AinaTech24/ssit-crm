import { sql } from "drizzle-orm";
import { Megaphone } from "lucide-react";
import { withTenant } from "@/db/client";
import { requireSession } from "@/lib/auth/session";
import { addressedToSql, audienceUserSql, canAddAnnouncement, canEditAnnouncement, ownPostSql } from "@/lib/announcements/access";
import { AnnouncementBoard } from "@/components/announcements/AnnouncementBoard";
import { branches, desks } from "@/db/schema";

export const dynamic = "force-dynamic";

export default async function AnnouncementsPage() {
  const session = await requireSession();
  const canAdd = canAddAnnouncement(session);
  const canEdit = canEditAnnouncement(session);
  // Owner and branch head run the board; anyone else granted edit is also a
  // reader of it, and still has to be able to mark and acknowledge notices.
  const runsBoard = canEdit && session.roles.some((r) => ["owner", "branch_head"].includes(r));

  const { rows, branchRows, deskRows } = await withTenant(session.tenantId, async (tx) => {
    let rRows: any[];
    if (canEdit) {
      const r = await tx.execute(sql`
        SELECT a.*, u.name AS created_by_name,
               ${addressedToSql(session)} AS addressed_to_me,
               EXISTS (SELECT 1 FROM announcement_reads ar WHERE ar.announcement_id = a.id AND ar.user_id = ${session.userId}::uuid AND ar.read_at IS NOT NULL) AS is_read,
               EXISTS (SELECT 1 FROM announcement_reads ar WHERE ar.announcement_id = a.id AND ar.user_id = ${session.userId}::uuid AND ar.acknowledged_at IS NOT NULL) AS is_acknowledged,
               (SELECT count(*)::int FROM announcement_attachments aa WHERE aa.announcement_id = a.id AND aa.deleted_at IS NULL) AS attachment_count,
               (SELECT count(*)::int FROM announcement_reads ar WHERE ar.announcement_id = a.id) AS read_count,
               (SELECT count(*)::int FROM announcement_reads ar WHERE ar.announcement_id = a.id AND ar.acknowledged_at IS NOT NULL) AS ack_count
        FROM announcements a LEFT JOIN users u ON u.id = a.created_by_user_id
        WHERE a.tenant_id = ${session.tenantId}::uuid
          AND ${audienceUserSql(session, true)}
        ORDER BY a.is_pinned DESC, COALESCE(a.published_at, a.created_at) DESC
        LIMIT 200
      `);
      rRows = r.rows;
    } else {
      const mine = canAdd ? ownPostSql(session) : sql`FALSE`;
      const r = await tx.execute(sql`
        SELECT a.id, a.title, a.body, a.category, a.is_pinned, a.published_at, a.expires_at, a.audience_roles, a.branch_id,
               a.requires_ack,
               ${addressedToSql(session)} AS addressed_to_me,
               (SELECT count(*)::int FROM announcement_attachments aa WHERE aa.announcement_id = a.id AND aa.deleted_at IS NULL) AS attachment_count,
               (ar.read_at IS NOT NULL) AS is_read,
               (ar.acknowledged_at IS NOT NULL) AS is_acknowledged,
               u.name AS created_by_name
        FROM announcements a
        LEFT JOIN users u ON u.id = a.created_by_user_id
        LEFT JOIN announcement_reads ar ON ar.announcement_id = a.id AND ar.user_id = ${session.userId}::uuid
        WHERE a.tenant_id = ${session.tenantId}::uuid
          AND (${addressedToSql(session)} OR ${mine})
        ORDER BY a.is_pinned DESC, a.published_at DESC
        LIMIT 100
      `);
      rRows = r.rows;
    }

    const bList = await tx
      .select({ id: branches.id, name: branches.name })
      .from(branches)
      .orderBy(branches.name);

    // Sub-branches are the unit a notice is usually aimed at — most firms run
    // one registered branch, so "Target Branch" alone offered no real choice.
    const dList = await tx
      .select({ id: desks.id, name: desks.name })
      .from(desks)
      .orderBy(desks.name);

    return { rows: rRows, branchRows: bList, deskRows: dList };
  });

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2"><Megaphone className="size-6 text-brand-cyan" /> Announcements</h1>
      </div>
      <AnnouncementBoard rows={rows} branches={branchRows} desks={deskRows} canAdd={canAdd} canEdit={canEdit} runsBoard={runsBoard} />
    </div>
  );
}
