/**
 * Who is "in" an AMC meeting: tagged by name, a member of the tagged branch, or the person who recorded
 * it. Someone without the "view AMC meetings" permission still sees these meetings - and only these.
 */

import { sql, type SQL } from "drizzle-orm";

/** WHERE fragment over `amc_meetings m`. */
export function amcParticipantSql(userId: string): SQL {
  return sql`(jsonb_exists(COALESCE(m.collaborator_user_ids, '[]'::jsonb), ${userId})
              OR m.created_by_user_id = ${userId}::uuid
              OR m.branch_id = (SELECT pu.branch_id FROM users pu WHERE pu.id = ${userId}::uuid))`;
}
