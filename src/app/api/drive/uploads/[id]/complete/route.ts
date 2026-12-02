import { handleApiError } from "@/lib/api/error-handler";
/**
 * POST /api/drive/uploads/:id/complete   { fileId? }
 *
 * Direct upload, step 2: the browser has sent the last piece. Google is asked whether the whole file is there
 * (and that its size is what was announced); then it is shared by link if the content library asked for that,
 * and the Drive link is returned.
 */

import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { withTenant } from "@/db/client";
import { requireSession } from "@/lib/auth/session";
import { requireAny } from "@/lib/auth/rbac";
import { driveUploads } from "@/db/schema";
import { finishDirectUpload, getDriveConfig, shareFileWithLink } from "@/lib/integrations/google-drive";

export const dynamic = "force-dynamic";

const Body = z.object({ fileId: z.string().min(5).max(200).optional() });

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const session = await requireSession();
    requireAny(session.roles, ["social_tracker.manage", "content_library.add", "template.edit"], session.permissions);
    const parsed = Body.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });

    const row = await withTenant(session.tenantId, async (tx) => {
      const [r] = await tx
        .select()
        .from(driveUploads)
        .where(and(eq(driveUploads.id, id), eq(driveUploads.tenantId, session.tenantId)))
        .limit(1);
      return r ?? null;
    });
    if (!row || !row.sessionUrl) return NextResponse.json({ error: "not found" }, { status: 404 });
    if (row.createdBy && row.createdBy !== session.userId) return NextResponse.json({ error: "not found" }, { status: 404 });
    const cfg = await withTenant(session.tenantId, (tx) => getDriveConfig(tx, session.tenantId));
    if (!cfg?.refreshToken) return NextResponse.json({ error: "Google Drive is not connected." }, { status: 409 });

    let out: { fileId: string; url: string };
    try {
      out = await finishDirectUpload(cfg, { sessionUrl: row.sessionUrl, size: row.sizeBytes, fileId: parsed.data.fileId });
    } catch (e: any) {
      const message = String(e?.message ?? e).slice(0, 300);
      await withTenant(session.tenantId, (tx) =>
        tx.update(driveUploads).set({ error: message, updatedAt: new Date() }).where(eq(driveUploads.id, id))
      );
      return NextResponse.json({ error: message }, { status: 409 });
    }

    let note: string | null = null;
    if (row.sharePublic) {
      try {
        await shareFileWithLink(cfg, out.fileId);
      } catch (e: any) {
        note = `Uploaded, but Google would not make the link public: ${String(e?.message ?? e).slice(0, 200)}`;
      }
    }
    await withTenant(session.tenantId, (tx) =>
      tx
        .update(driveUploads)
        .set({ status: "done", driveFileId: out.fileId, driveUrl: out.url, error: note, sessionUrl: null, finishedAt: new Date(), updatedAt: new Date() })
        .where(eq(driveUploads.id, id))
    );
    return NextResponse.json({
      id,
      status: "done",
      driveUrl: out.url,
      driveFileId: out.fileId,
      driveFolder: row.driveFolder,
      contentType: row.contentType,
      shared: row.sharePublic && !note,
      note,
    });
  } catch (err: any) {
    return handleApiError(err);
  }
}
