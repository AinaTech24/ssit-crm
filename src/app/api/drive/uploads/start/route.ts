import { handleApiError } from "@/lib/api/error-handler";
/**
 * POST /api/drive/uploads/start   { fileName, contentType, size, kind, source, folderDate?, sharePublic? }
 *
 * Direct upload, step 1: the file goes from the browser straight to Google Drive, so it is never stored in the
 * CRM and has no size limit of ours. This checks Drive is connected, opens a resumable upload in the right month
 * folder, and returns the one-off address the browser sends the file to. Step 2 is
 * POST /api/drive/uploads/:id/complete once the last piece has gone.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { withTenant } from "@/db/client";
import { requireSession } from "@/lib/auth/session";
import { requireAny } from "@/lib/auth/rbac";
import { assertActiveLicense } from "@/lib/auth/license";
import { driveUploads } from "@/db/schema";
import { getDriveConfig, saveDriveConfig, startDirectUpload } from "@/lib/integrations/google-drive";
import { allowedForDrive } from "@/lib/integrations/drive-limits";
import { isIsoDate } from "@/lib/dhandho/schedule";
import { requestBaseUrl } from "@/lib/url/request-base";

export const dynamic = "force-dynamic";

const Body = z.object({
  fileName: z.string().min(1).max(300),
  contentType: z.string().min(1).max(120),
  size: z.number().int().positive(),
  kind: z.enum(["video", "any"]).default("video"),
  source: z.enum(["social_tracker", "content_library"]).default("social_tracker"),
  folderDate: z.string().refine(isIsoDate, "Use a valid date").optional(),
  sharePublic: z.boolean().default(false),
});

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession();
    requireAny(session.roles, ["social_tracker.manage", "content_library.add", "template.edit"], session.permissions);
    await assertActiveLicense(session.tenantId, session.roles);
    const parsed = Body.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });
    const b = parsed.data;
    if (!allowedForDrive(b.contentType, b.fileName, b.kind)) {
      return NextResponse.json(
        { error: b.kind === "video" ? "Only video files can be sent to Google Drive from here." : "This kind of file cannot be sent to Google Drive from here. Use an image, PDF, document, audio or video." },
        { status: 400 }
      );
    }
    const cfg = await withTenant(session.tenantId, (tx) => getDriveConfig(tx, session.tenantId));
    if (!cfg?.refreshToken) {
      return NextResponse.json(
        { error: "Google Drive is not connected yet. Ask an owner or admin to connect it in Settings -> Google Drive.", code: "not_connected" },
        { status: 409 }
      );
    }

    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const folderDate = b.folderDate ?? today;
    // The page's own address (Google answers only that address's browser).
    const origin = req.headers.get("origin") || (await requestBaseUrl());
    const out = await startDirectUpload(cfg, { fileName: b.fileName, contentType: b.contentType, size: b.size, folderDate, origin });
    if (out.newRootFolderId) await withTenant(session.tenantId, (tx) => saveDriveConfig(tx, session.tenantId, { ...cfg, rootFolderId: out.newRootFolderId }));

    const row = await withTenant(session.tenantId, async (tx) => {
      const [r] = await tx
        .insert(driveUploads)
        .values({
          tenantId: session.tenantId,
          createdBy: session.userId,
          source: b.source,
          fileName: b.fileName,
          contentType: b.contentType,
          sizeBytes: b.size,
          storageKey: null,
          folderDate,
          driveFolder: out.folder,
          sessionUrl: out.sessionUrl,
          sharePublic: b.source === "content_library" && b.sharePublic,
          status: "uploading",
          attempts: 1,
        })
        .returning({ id: driveUploads.id });
      return r;
    });
    return NextResponse.json({ id: row.id, sessionUrl: out.sessionUrl }, { status: 201 });
  } catch (err: any) {
    return handleApiError(err);
  }
}
