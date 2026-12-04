/**
 * Who may see an announcement — and therefore its files.
 *
 * The board's GET already narrows notices by published / not-expired / branch
 * / audience-role. An attachment route that only checked "are you in this
 * tenant" would hand the file to someone the notice was deliberately scoped
 * away from, which is the usual way a filtered list gets undone by a direct
 * URL. So both attachment routes decide visibility HERE, against the same
 * conditions, rather than re-deriving them.
 */

import { sql } from "drizzle-orm";
import type { SessionUser } from "@/lib/auth/session";
import { can } from "@/lib/auth/rbac";

type Rights = Pick<SessionUser, "roles" | "permissions">;

/** Post a new notice (and attach files to the ones you posted). */
export function canAddAnnouncement(session: Rights): boolean {
  return can(session.roles, "announcement.add", session.permissions);
}

/** Change any notice: edit, publish, pin, delete, manage its files. */
export function canEditAnnouncement(session: Rights): boolean {
  return can(session.roles, "announcement.edit", session.permissions);
}

/**
 * Per-person audience (announcements.audience_user_ids). A notice aimed at named
 * people is shown only to them and to whoever wrote it; the owner still sees it
 * on the manage board (`ownerSeesAll`) but not in their own banner / badge.
 * Expects the announcements table aliased `a`.
 */
export function audienceUserSql(session: { userId: string; roles: string[] }, ownerSeesAll = false) {
  // Notices that AMC meetings used to post for the people tagged on them stay off the board, banner and
  // badge for everyone (those people are told by notification and pop-up instead).
  const notAmcInvite = sql`NOT (a.category = 'amc_meeting' AND jsonb_array_length(COALESCE(a.audience_user_ids, '[]'::jsonb)) > 0)`;
  if (ownerSeesAll && session.roles.includes("owner")) return notAmcInvite;
  return sql`(${notAmcInvite} AND (a.audience_user_ids IS NULL OR jsonb_array_length(a.audience_user_ids) = 0
    OR a.audience_user_ids ? ${session.userId}::text OR a.created_by_user_id = ${session.userId}::uuid))`;
}

/**
 * The reader's test: published, not expired, and aimed at this person's branch,
 * sub-branch, role and (where named) them. Expects announcements aliased `a`.
 */
export function addressedToSql(session: Pick<SessionUser, "userId" | "roles" | "branchId">) {
  const rolesJson = JSON.stringify(session.roles);
  return sql`(a.published_at IS NOT NULL AND a.published_at <= now()
    AND (a.expires_at IS NULL OR a.expires_at > now())
    AND (a.branch_id IS NULL OR a.branch_id = ${session.branchId ?? null})
    -- Desk scope, read from the user row so a move between sub-branches
    -- takes effect on the next request rather than the next login.
    AND (a.desk_id IS NULL OR a.desk_id = (SELECT desk_id FROM users WHERE id = ${session.userId}::uuid))
    AND (
      a.audience_roles IS NULL
      OR jsonb_array_length(a.audience_roles) = 0
      OR a.audience_roles ?| array(SELECT jsonb_array_elements_text(${rolesJson}::jsonb))
    )
    AND ${audienceUserSql(session)})`;
}

/**
 * A notice this person posted, for someone allowed to post. Still goes through
 * audienceUserSql so the hidden AMC-meeting invites stay off the board.
 */
export function ownPostSql(session: Pick<SessionUser, "userId" | "roles">) {
  return sql`(a.created_by_user_id = ${session.userId}::uuid AND ${audienceUserSql(session)})`;
}

/**
 * Can this session see this announcement? Editors see everything in their own
 * firm, including drafts. Everyone else gets the reader's test, and someone who
 * may post also sees what they posted themselves (so they can attach to it).
 */
export async function canViewAnnouncement(
  tx: any,
  session: SessionUser,
  announcementId: string
): Promise<boolean> {
  const visible = canEditAnnouncement(session)
    ? audienceUserSql(session, true)
    : canAddAnnouncement(session)
      ? sql`(${addressedToSql(session)} OR ${ownPostSql(session)})`
      : addressedToSql(session);
  const r = await tx.execute(sql`
    SELECT 1 FROM announcements a
    WHERE a.id = ${announcementId}::uuid AND a.tenant_id = ${session.tenantId}::uuid
      AND ${visible}
    LIMIT 1
  `);
  return r.rows.length > 0;
}
