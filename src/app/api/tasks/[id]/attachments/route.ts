import { handleApiError } from "@/lib/api/error-handler";
/**
 * Task file attachments.
 *
 *   GET  /api/tasks/[id]/attachments  — list (uploader names)
 *   POST /api/tasks/[id]/attachments  — multipart upload. Accepts a single
 *        `file` or a repeated `files` field, so one picker handles both.
 *
 * Server-side upload (small files): the buffer is written to S3 under a
 * tenant-scoped key. Download is via the secure streaming route.
 */

import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { withTenant } from "@/db/client";
import { requireSession } from "@/lib/auth/session";
import { can, requireAny } from "@/lib/auth/rbac";
import { assertActiveLicense } from "@/lib/auth/license";
import { recordAudit, clientMetaFromHeaders } from "@/lib/audit";
import { tasks, taskAttachments, users } from "@/db/schema";
import { putObject, objectSize } from "@/lib/storage/s3";
import { assignedToMarketing } from "@/lib/tasks/marketing-content";
import { isTaskParticipant } from "@/lib/tasks/access";
import { createNotification } from "@/lib/notifications/create";
import { z } from "zod";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// A task has NO size limit: the browser sends each file straight to storage (./upload-url) and registers
// it here as JSON. Only the older multipart form, which passes through this server's memory, is bounded -
// that is protection for the server, not a limit on tasks.
const MAX_MULTIPART_BYTES = 100 * 1024 * 1024;
// Bound on ONE request, not on a task.
const MAX_FILES_PER_REQUEST = 20;

const Registered = z.object({
  files: z
    .array(
      z.object({
        key: z.string().min(10).max(600),
        fileName: z.string().min(1).max(300),
        contentType: z.string().max(200).optional(),
      })
    )
    .min(1)
    .max(MAX_FILES_PER_REQUEST),
});

const cleanName = (n: string | null | undefined) => (n || "attachment").replace(/[^\w.\- ]+/g, "_").slice(0, 180);

// Assignee, creator, named approver and collaborators all take part in the task.
const ownsTask = isTaskParticipant;

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const session = await requireSession();
    requireAny(session.roles, ["task.view.all", "task.view.assigned"], session.permissions);
    const canViewAll = can(session.roles, "task.view.all", session.permissions);
    const rows = await withTenant(session.tenantId, async (tx) => {
      const [t] = await tx
        .select({ assigneeId: tasks.assigneeId, createdById: tasks.createdById, collaboratorIds: tasks.collaboratorIds, approverId: sql<string | null>`${tasks.meta}->>'approverId'` })
        .from(tasks)
        .where(and(eq(tasks.id, id), eq(tasks.tenantId, session.tenantId)))
        .limit(1);
      if (!t) return null;
      if (!canViewAll && !ownsTask(t, session.userId)) return null;
      return tx
        .select({ a: taskAttachments, uploaderName: users.name })
        .from(taskAttachments)
        .leftJoin(users, eq(users.id, taskAttachments.uploadedBy))
        .where(and(eq(taskAttachments.taskId, id), eq(taskAttachments.tenantId, session.tenantId), isNull(taskAttachments.deletedAt)))
        .orderBy(desc(taskAttachments.createdAt));
    });
    if (rows === null) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json({ attachments: rows.map((r) => ({ ...r.a, uploaderName: r.uploaderName })) });
  } catch (err: any) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const session = await requireSession();
    // Someone working the task (assignee, collaborator, approver) may attach even when
    // their own permission list has no task.edit.* — the per-task check below decides.
    requireAny(session.roles, ["task.edit.all", "task.edit.assigned", "task.view.all", "task.view.assigned"], session.permissions);
    await assertActiveLicense(session.tenantId, session.roles);
    const canEditAll = can(session.roles, "task.edit.all", session.permissions);
    const clientMeta = clientMetaFromHeaders(req.headers);

    // Two ways in. The browser normally sends the file STRAIGHT to storage (see ./upload-url, so
    // there is no size limit of ours) and then registers it here as JSON; the older multipart
    // form still works for small files.
    type Staged = { safeName: string; contentType: string | null; size: number; storageKey: string; buf?: Buffer };
    let staged: Staged[] = [];
    if ((req.headers.get("content-type") ?? "").includes("application/json")) {
      const parsed = Registered.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });
      const prefix = `tenants/${session.tenantId}/tasks/${id}/`;
      for (const f of parsed.data.files) {
        if (!f.key.startsWith(prefix) || f.key.includes("..")) return NextResponse.json({ error: "invalid file" }, { status: 400 });
        const size = await objectSize(f.key);
        if (size == null) return NextResponse.json({ error: `"${f.fileName}" did not finish uploading - try again` }, { status: 400 });
        staged.push({ safeName: cleanName(f.fileName), contentType: f.contentType || null, size, storageKey: f.key });
      }
    } else {
      const form = await req.formData().catch(() => null);
      // `files` is the multi-select field; `file` is the original single-file
      // contract, still honoured so nothing that posts one file has to change.
      const picked = [...(form?.getAll("files") ?? []), ...(form?.getAll("file") ?? [])].filter(
        (v): v is File => typeof v !== "string" && v != null
      );
      if (picked.length === 0) return NextResponse.json({ error: "file required" }, { status: 400 });
      if (picked.length > MAX_FILES_PER_REQUEST) {
        return NextResponse.json({ error: `at most ${MAX_FILES_PER_REQUEST} files per request` }, { status: 400 });
      }
      const heavy = picked.find((f) => f.size > MAX_MULTIPART_BYTES);
      if (heavy) return NextResponse.json({ error: `"${heavy.name}" is too large for this form - refresh the page and try again` }, { status: 400 });
      // Read + name every file BEFORE opening the transaction, so a slow client
      // upload never holds a DB connection open.
      staged = await Promise.all(
        picked.map(async (file, i) => {
          const safeName = cleanName(file.name);
          const buf = Buffer.from(await file.arrayBuffer());
          // The index keeps two identically-named, identically-sized files in ONE pick from colliding on the same key.
          const rand =
            Math.abs(buf.length ^ (safeName.length * 2654435761)).toString(36) +
            safeName.length.toString(36) +
            i.toString(36);
          return {
            safeName,
            contentType: file.type || null,
            size: file.size,
            buf,
            storageKey: `tenants/${session.tenantId}/tasks/${id}/${rand}-${safeName}`,
          };
        })
      );
    }
    if (staged.length === 0) return NextResponse.json({ error: "file required" }, { status: 400 });

    const outcome = await withTenant(session.tenantId, async (tx) => {
      const [t] = await tx
        .select({
          assigneeId: tasks.assigneeId,
          createdById: tasks.createdById,
          collaboratorIds: tasks.collaboratorIds,
          approverId: sql<string | null>`${tasks.meta}->>'approverId'`,
          type: tasks.type,
          department: tasks.department,
          title: tasks.title,
          approvalStatus: tasks.approvalStatus,
          meta: tasks.meta,
        })
        .from(tasks)
        .where(and(eq(tasks.id, id), eq(tasks.tenantId, session.tenantId)))
        .limit(1);
      if (!t) return "not_found" as const;
      if (!canEditAll && !ownsTask(t, session.userId)) return "forbidden" as const;

      // A task handed to a marketing person by someone else is marketing work whatever
      // department it was filed under: big creatives allowed, and it goes for sign-off.
      let assigneeIsMarketing = false;
      if (t.assigneeId && t.createdById && t.assigneeId !== t.createdById) {
        const [a] = await tx.select({ roles: users.roles }).from(users).where(and(eq(users.id, t.assigneeId), eq(users.tenantId, session.tenantId))).limit(1);
        assigneeIsMarketing = assignedToMarketing(a?.roles as string[] | null, t.assigneeId, t.createdById);
      }
      const isMarketingTask = t.type === "marketing_content" || t.department === "marketing" || assigneeIsMarketing;
      for (const st of staged) {
        if (st.buf) await putObject(st.storageKey, st.buf, st.contentType || "application/octet-stream");
      }

      const rows = await tx
        .insert(taskAttachments)
        .values(
          staged.map((st) => ({
            tenantId: session.tenantId,
            taskId: id,
            uploadedBy: session.userId,
            fileName: st.safeName,
            contentType: st.contentType,
            sizeBytes: st.size,
            storageKey: st.storageKey,
          }))
        )
        .returning();
      await recordAudit(tx, {
        tenantId: session.tenantId,
        actorUserId: session.userId,
        action: "task.attachment.add",
        entityType: "task",
        entityId: id,
        after: { attachmentIds: rows.map((r) => r.id), fileNames: staged.map((st) => st.safeName) } as any,
        ...clientMeta,
      });

      // The marketing person attaching their work to a task someone gave them sends it to
      // whoever assigned it for approval (once Approved it shows as Approved on the task).
      // Already waiting or already approved: nothing to resend.
      let submittedForApproval = false;
      if (isMarketingTask && t.assigneeId === session.userId && t.approvalStatus !== "pending" && t.approvalStatus !== "approved") {
        const approverId = t.approverId || t.createdById;
        const patch: Record<string, unknown> = { approvalStatus: "pending", submittedAt: new Date(), requiresApproval: true, updatedAt: new Date() };
        if (!t.approverId && approverId) patch.meta = { ...((t.meta as Record<string, unknown> | null) ?? {}), approverId };
        if (t.department !== "marketing") patch.department = "marketing";
        await tx.update(tasks).set(patch as any).where(and(eq(tasks.id, id), eq(tasks.tenantId, session.tenantId)));
        submittedForApproval = true;
        if (approverId && approverId !== session.userId) {
          const [me] = await tx.select({ name: users.name }).from(users).where(eq(users.id, session.userId)).limit(1);
          await createNotification(tx, {
            tenantId: session.tenantId,
            userId: approverId,
            kind: "task.approval_requested",
            title: `Approval needed: ${t.title}`,
            body: `${me?.name ?? "A teammate"} attached ${staged.length === 1 ? staged[0].safeName : `${staged.length} files`} and sent it for your approval`,
            severity: "info",
            linkUrl: "/dashboard/tasks?approval=mine",
            meta: { task_id: id },
          });
        }
      }
      // `attachment` (singular) kept for the original single-file contract.
      return { attachments: rows, attachment: rows[0], submittedForApproval } as const;
    });

    if (outcome === "not_found") return NextResponse.json({ error: "not found" }, { status: 404 });
    if (outcome === "forbidden") return NextResponse.json({ error: "you can only attach to your own tasks" }, { status: 403 });
    return NextResponse.json(outcome, { status: 201 });
  } catch (err: any) {
    return handleApiError(err);
  }
}
