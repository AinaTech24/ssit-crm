/** Safe to import from browser code (no server dependencies). */

/**
 * Files go from the browser straight to Google Drive with no size limit of ours. This ceiling (5 GB, the most a
 * single storage upload allows) applies only to the fallback that stages a file in the CRM's storage when the
 * browser cannot reach Google directly.
 */
export const MAX_DRIVE_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;

export const formatMb = (bytes: number) =>
  bytes >= 1024 * 1024 * 1024 ? `${(bytes / 1024 / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} GB` : `${Math.round(bytes / 1024 / 1024)} MB`;

/** What a Drive upload box takes: just videos (the Social Media Tracker), or any usual content file. */
export type DriveKind = "video" | "any";

export const DRIVE_ACCEPT: Record<DriveKind, string> = {
  video: "video/*",
  any: "image/*,video/*,audio/*,application/pdf,.pdf,.ppt,.pptx,.doc,.docx,.xls,.xlsx,.md",
};

const EXT = (name: string) => (name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "");
const OFFICE_EXT = new Set(["pdf", "ppt", "pptx", "doc", "docx", "xls", "xlsx", "md"]);

/** Whether a file may go to Drive from a box of this kind. */
export function allowedForDrive(contentType: string, fileName: string, kind: DriveKind): boolean {
  const t = contentType.toLowerCase();
  if (t.startsWith("video/")) return true;
  if (kind === "video") return false;
  return t.startsWith("image/") || t.startsWith("audio/") || t === "application/pdf" || t === "text/markdown" || OFFICE_EXT.has(EXT(fileName));
}

/** The content library's own kind of asset for a file. */
export function assetTypeOf(contentType: string, fileName: string): "image" | "pdf" | "presentation" | "video" | "audio" | "article" | "other" {
  const t = contentType.toLowerCase();
  const e = EXT(fileName);
  if (t.startsWith("image/")) return "image";
  if (t.startsWith("video/")) return "video";
  if (t.startsWith("audio/")) return "audio";
  if (t === "application/pdf" || e === "pdf") return "pdf";
  if (e === "ppt" || e === "pptx") return "presentation";
  if (e === "md" || t === "text/markdown") return "article";
  return "other";
}

/**
 * The links to keep for a file that is in Drive. A file shared with "anyone with the link" gets direct
 * links, so it can be previewed in the library and sent to clients; otherwise (and for videos, which are
 * watched on Drive) the Drive page link.
 */
export function driveLinks(f: { fileId: string; webViewLink: string; contentType: string; fileName: string; shared: boolean }): {
  fileUrl: string;
  thumbnailUrl?: string;
} {
  if (!f.shared) return { fileUrl: f.webViewLink };
  const type = assetTypeOf(f.contentType, f.fileName);
  if (type === "video") return { fileUrl: f.webViewLink };
  const id = encodeURIComponent(f.fileId);
  if (type === "image") {
    return { fileUrl: `https://drive.google.com/uc?export=view&id=${id}`, thumbnailUrl: `https://drive.google.com/thumbnail?id=${id}&sz=w1000` };
  }
  return { fileUrl: `https://drive.google.com/uc?export=download&id=${id}` };
}
