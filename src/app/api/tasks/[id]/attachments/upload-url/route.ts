import { handleApiError } from "@/lib/api/error-handler";
/**
 * POST /api/tasks/[id]/attachments/upload-url   { fileName, contentType }
 *
 * Step 1 of attaching a file of ANY size to a task: returns a one-off storage address so the browser
 * sends the file straight to storage (it never passes through this server, so there is no size limit
 * of ours). Step 2 is POST /api/tasks/[id]/attachments with the returned key, which registers the file.
 */

import { NextRequest, NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { withTenant } from "@/db/client";
import { requireSession } from "@/lib/auth/session";
import { can, requireAny } from "@/lib/auth/rbac";
import { assertActiveLicense } from "@/lib/auth/license";
import { tasks } from "@/db/schema";
import { presignedPutUrl } from "@/lib/storage/s3";
import { isTaskParticipant } from "@/lib/tasks/access";

export const dynamic = "force-dynamic";

const Body = z.object({
  fileName: z.string().min(1).max(300),
  contentType: z.string().max(200).optional(),
});

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const session = await requireSession();
    requireAny(session.roles, ["task.edit.all", "task.edit.assigned", "task.view.all", "task.view.assigned"], session.permissions);
    await assertActiveLicense(session.tenantId, session.roles);
    const parsed = Body.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });
    const canEditAll = can(session.roles, "task.edit.all", session.permissions);

    const allowed = await withTenant(session.tenantId, async (tx) => {
      const [t] = await tx
        .select({
          assigneeId: tasks.assigneeId,
          createdById: tasks.createdById,
          collaboratorIds: tasks.collaboratorIds,
          approverId: sql<string | null>`${tasks.meta}->>'approverId'`,
        })
        .from(tasks)
        .where(and(eq(tasks.id, id), eq(tasks.tenantId, session.tenantId)))
        .limit(1);
      if (!t) return "not_found" as const;
      return canEditAll || isTaskParticipant(t, session.userId) ? ("ok" as const) : ("forbidden" as const);
    });
    if (allowed === "not_found") return NextResponse.json({ error: "not found" }, { status: 404 });
    if (allowed === "forbidden") return NextResponse.json({ error: "you can only attach to your own tasks" }, { status: 403 });

    const safe = parsed.data.fileName.replace(/[^\w.\- ]+/g, "_").slice(0, 150);
    const rand = Math.random().toString(36).slice(2, 8);
    const key = `tenants/${session.tenantId}/tasks/${id}/${Date.now()}-${rand}-${safe}`;
    // Six hours: a large video on an ordinary office connection needs far more than ten minutes.
    const url = await presignedPutUrl(key, parsed.data.contentType || "application/octet-stream", 6 * 3600);
    return NextResponse.json({ url, key });
  } catch (err: any) {
    return handleApiError(err);
  }
}
