"use client";

/**
 * "Upload to Google Drive" - for videos (Social Media Tracker) and, in the content library, any usual content
 * file. The file goes from the browser STRAIGHT to Google Drive, piece by piece with a progress bar, so it is never
 * stored in the CRM and has no size limit of ours:
 *
 *   1. POST /api/drive/uploads/start        - checks Drive is connected, opens an upload in the month folder
 *   2. PUT  <Google's address>              - the file itself, 8 MiB at a time (a dropped piece is resumed)
 *   3. POST /api/drive/uploads/:id/complete - Google confirms the whole file is there; the Drive link comes back
 *
 * If the browser cannot reach Google directly, the older route is used instead: the file is staged in the CRM's
 * storage (up to 5 GB) and copied to Drive in the background.
 *
 * `onDone(link, info)` receives the link to store; the caller keeps it. Staff can also just type a link.
 */

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, CloudUpload, Loader2, RotateCcw } from "lucide-react";
import { DRIVE_ACCEPT, MAX_DRIVE_UPLOAD_BYTES, allowedForDrive, assetTypeOf, driveLinks, formatMb, type DriveKind } from "@/lib/integrations/drive-limits";

/** What the caller learns when a file is in Drive. */
export type DriveDone = {
  /** The link to store: the Drive page, or direct links when shared. */
  url: string;
  thumbnailUrl?: string;
  /** The content library's kind of asset (image, pdf, video...). */
  assetType: string;
  fileName: string;
  shared: boolean;
};

type Phase =
  | { kind: "idle" }
  | { kind: "sending"; pct: number; name: string }
  | { kind: "copying"; name: string; id: string }
  | { kind: "done"; name: string; folder: string | null; note?: string | null }
  | { kind: "error"; message: string; retryId?: string; name?: string };

const PIECE = 8 * 1024 * 1024; // a multiple of 256 KiB, as Google requires
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The browser could not reach Google directly (blocked, or not allowed from this address). */
class DirectBlocked extends Error {}

type PieceResult = { status: number; range: string | null; body: string };

/** PUT one piece (or, with no `piece`, ask how much has arrived) to Google's upload address. */
function putPiece(url: string, piece: Blob | null, from: number, total: number, onBytes?: (n: number) => void): Promise<PieceResult> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("content-range", piece ? `bytes ${from}-${from + piece.size - 1}/${total}` : `bytes */${total}`);
    if (onBytes) xhr.upload.onprogress = (e) => e.lengthComputable && onBytes(e.loaded);
    xhr.onload = () => resolve({ status: xhr.status, range: xhr.getResponseHeader("Range"), body: xhr.responseText });
    xhr.onerror = () => resolve({ status: 0, range: null, body: "" });
    xhr.send(piece ?? undefined);
  });
}

/** "bytes=0-8388607" -> 8388608 (how many bytes Google holds). */
function receivedFrom(range: string | null): number | null {
  const m = range?.match(/bytes=0-(\d+)/);
  return m ? Number(m[1]) + 1 : null;
}

function idOf(body: string): string | undefined {
  try {
    return (JSON.parse(body) as { id?: string }).id;
  } catch {
    return undefined;
  }
}

/** Send the whole file; resolves with the file id when Google replies with it (it may not be readable). */
async function sendDirect(url: string, file: File, onPct: (n: number) => void): Promise<string | undefined> {
  let offset = 0;
  let firstPiece = true;
  while (offset < file.size) {
    const end = Math.min(offset + PIECE, file.size);
    let sent = false;
    for (let attempt = 0; attempt < 5 && !sent; attempt++) {
      const res = await putPiece(url, file.slice(offset, end), offset, file.size, (loaded) => onPct(Math.min(99, Math.round(((offset + loaded) / file.size) * 100))));
      if (res.status === 200 || res.status === 201) return idOf(res.body);
      if (res.status === 308) {
        offset = receivedFrom(res.range) ?? end; // Google says how far it got; otherwise this piece landed
        sent = true;
        break;
      }
      if (res.status === 0 && firstPiece && attempt >= 1) throw new DirectBlocked("The browser could not reach Google Drive directly.");
      if (res.status !== 0 && res.status < 500 && res.status !== 429) throw new Error(`Google Drive refused the upload (HTTP ${res.status}).`);
      // A dropped or failed piece: wait, ask Google how much it has, and carry on from there.
      await sleep(1500 * (attempt + 1));
      const probe = await putPiece(url, null, 0, file.size);
      if (probe.status === 200 || probe.status === 201) return idOf(probe.body);
      if (probe.status === 308) offset = receivedFrom(probe.range) ?? offset;
      if (offset >= end) sent = true;
    }
    if (!sent) throw new Error("The connection to Google Drive kept failing - try again in a few minutes.");
    firstPiece = false;
    onPct(Math.min(99, Math.round((offset / file.size) * 100)));
  }
  return undefined;
}

/** The older route: PUT the file with progress to the CRM's storage (retried if the network blips). */
function putWithProgress(url: string, file: File, onPct: (n: number) => void): Promise<void> {
  const once = () =>
    new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url);
      xhr.setRequestHeader("content-type", file.type || "application/octet-stream");
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onPct(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (HTTP ${xhr.status}).`)));
      xhr.onerror = () => reject(new Error("The connection dropped during the upload."));
      xhr.send(file);
    });
  return (async () => {
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        onPct(0);
        return await once();
      } catch (e) {
        last = e;
        await sleep(1500 * (attempt + 1));
      }
    }
    throw last instanceof Error ? last : new Error("Upload failed.");
  })();
}

export function DriveVideoUploader({
  source = "social_tracker",
  folderDate,
  onDone,
  disabled,
  kind = "video",
  label,
  shareOption = false,
  file,
}: {
  source?: "social_tracker" | "content_library";
  /** yyyy-mm-dd - the month folder in Drive follows this (the post's date). */
  folderDate?: string;
  onDone: (driveUrl: string, info: DriveDone) => void;
  disabled?: boolean;
  /** "video" takes videos only; "any" also images, PDFs and documents. */
  kind?: DriveKind;
  label?: string;
  /** Offer "anyone with the link can view" (content library: so it can be previewed and sent to clients). */
  shareOption?: boolean;
  /** A file chosen elsewhere on the page: it is sent to Drive as soon as it arrives here. */
  file?: File | null;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [share, setShare] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const sentFile = useRef<File | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function finish(j: Record<string, unknown>, name: string) {
    setPhase({ kind: "done", name, folder: (j.driveFolder as string) ?? null, note: (j.note as string) ?? null });
    const type = String(j.contentType ?? "");
    const links = driveLinks({ fileId: String(j.driveFileId ?? ""), webViewLink: String(j.driveUrl), contentType: type, fileName: name, shared: !!j.shared });
    onDone(links.fileUrl, { url: links.fileUrl, thumbnailUrl: links.thumbnailUrl, assetType: assetTypeOf(type, name), fileName: name, shared: !!j.shared });
  }

  /** Staged route: poll the background copy until it ends. */
  async function watch(id: string, name: string) {
    setPhase({ kind: "copying", name, id });
    const until = Date.now() + 40 * 60_000;
    while (alive.current && Date.now() < until) {
      await sleep(2500);
      if (!alive.current) return;
      try {
        const j = await fetch(`/api/drive/uploads/${id}`, { cache: "no-store" }).then((r) => r.json());
        if (j.status === "done" && j.driveUrl) return finish(j, name);
        if (j.status === "failed") {
          setPhase({ kind: "error", message: j.error ?? "The copy to Google Drive failed.", retryId: id, name });
          return;
        }
      } catch {
        /* a missed poll is fine - try again */
      }
    }
    if (alive.current) setPhase({ kind: "error", message: "Still copying - check back in a few minutes, or paste the Drive link yourself.", name });
  }

  const contentTypeOf = (f: File) => f.type || (kind === "video" ? "video/mp4" : "application/octet-stream");

  /** The older route, used when the browser cannot reach Google directly. */
  async function pickStaged(f: File) {
    if (f.size > MAX_DRIVE_UPLOAD_BYTES) {
      setPhase({ kind: "error", message: `This file is ${formatMb(f.size)}. Without a direct connection to Google the limit is ${formatMb(MAX_DRIVE_UPLOAD_BYTES)} - upload it to Google Drive yourself and paste the link.` });
      return;
    }
    setPhase({ kind: "sending", pct: 0, name: f.name });
    const pre = await fetch("/api/drive/upload-url", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fileName: f.name, contentType: contentTypeOf(f), size: f.size, kind }),
    });
    const pj = await pre.json().catch(() => ({}));
    if (!pre.ok) {
      setPhase({ kind: "error", message: pj.error ?? `Could not start the upload (${pre.status}).` });
      return;
    }
    await putWithProgress(pj.url, f, (pct) => alive.current && setPhase({ kind: "sending", pct, name: f.name }));
    const q = await fetch("/api/drive/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: pj.key, fileName: f.name, contentType: contentTypeOf(f), source, folderDate, sharePublic: shareOption && share }),
    });
    const qj = await q.json().catch(() => ({}));
    if (!q.ok) {
      setPhase({ kind: "error", message: qj.error ?? `Could not queue the copy (${q.status}).` });
      return;
    }
    await watch(qj.id, f.name);
  }

  async function pick(f: File) {
    if (!allowedForDrive(f.type || "", f.name, kind)) {
      setPhase({ kind: "error", message: kind === "video" ? "Choose a video file." : "Choose an image, PDF, document, audio or video file." });
      return;
    }
    setPhase({ kind: "sending", pct: 0, name: f.name });
    try {
      const start = await fetch("/api/drive/uploads/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fileName: f.name, contentType: contentTypeOf(f), size: f.size, kind, source, folderDate, sharePublic: shareOption && share }),
      });
      const sj = await start.json().catch(() => ({}));
      if (!start.ok) {
        setPhase({ kind: "error", message: sj.error ?? `Could not start the upload (${start.status}).` });
        return;
      }
      let fileId: string | undefined;
      try {
        fileId = await sendDirect(sj.sessionUrl, f, (pct) => alive.current && setPhase({ kind: "sending", pct, name: f.name }));
      } catch (e) {
        if (e instanceof DirectBlocked) return await pickStaged(f);
        throw e;
      }
      if (alive.current) setPhase({ kind: "sending", pct: 100, name: f.name });
      const done = await fetch(`/api/drive/uploads/${sj.id}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fileId ? { fileId } : {}),
      });
      const dj = await done.json().catch(() => ({}));
      if (!done.ok) {
        setPhase({ kind: "error", message: dj.error ?? `Google Drive did not confirm the file (${done.status}).`, name: f.name });
        return;
      }
      finish(dj, f.name);
    } catch (e) {
      if (alive.current) setPhase({ kind: "error", message: e instanceof Error ? e.message : "Upload failed." });
    }
  }

  // A file chosen elsewhere on the page.
  useEffect(() => {
    if (file && file !== sentFile.current) {
      sentFile.current = file;
      void pick(file);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);

  async function retry(id: string, name: string) {
    const r = await fetch(`/api/drive/uploads/${id}/retry`, { method: "POST" });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      setPhase({ kind: "error", message: j.error ?? "Could not retry.", name });
      return;
    }
    await watch(id, name);
  }

  const busy = phase.kind === "sending" || phase.kind === "copying";

  return (
    <div className="space-y-1.5">
      <input
        ref={inputRef}
        type="file"
        accept={DRIVE_ACCEPT[kind]}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void pick(f);
        }}
      />
      <button
        type="button"
        disabled={disabled || busy}
        onClick={() => inputRef.current?.click()}
        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium hover:bg-secondary disabled:opacity-50"
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <CloudUpload className="size-3.5" />}
        {label ?? (kind === "video" ? "Upload video to Google Drive" : "Upload to Google Drive")}
      </button>
      {shareOption && (
        <label className="flex items-start gap-1.5 text-[11px] text-muted-foreground cursor-pointer">
          <input type="checkbox" className="size-3.5 rounded mt-px" checked={share} disabled={busy} onChange={(e) => setShare(e.target.checked)} />
          <span>Anyone with the link can view it (needed to preview it here and send it to clients)</span>
        </label>
      )}

      {phase.kind === "sending" && (
        <div className="space-y-1">
          <div className="h-1.5 w-full max-w-xs rounded-full bg-secondary overflow-hidden">
            <div className="h-full bg-primary transition-all" style={{ width: `${phase.pct}%` }} />
          </div>
          <div className="text-[11px] text-muted-foreground">
            {phase.pct >= 100 ? "Finishing" : "Sending"} {phase.name} to Google Drive - {phase.pct}%. Keep this page open until it finishes.
          </div>
        </div>
      )}
      {phase.kind === "copying" && (
        <div className="text-[11px] text-muted-foreground">Uploaded. Copying {phase.name} to Google Drive - you can keep working.</div>
      )}
      {phase.kind === "done" && (
        <div className="text-[11px] text-emerald-700 inline-flex items-center gap-1">
          <CheckCircle2 className="size-3.5" /> {phase.name} is in Google Drive{phase.folder ? ` (${phase.folder})` : ""}. The link is filled in.
        </div>
      )}
      {phase.kind === "done" && phase.note && <div className="text-[11px] text-amber-700">{phase.note}</div>}
      {phase.kind === "error" && (
        <div className="text-[11px] text-destructive flex items-center gap-2 flex-wrap">
          <span>{phase.message}</span>
          {phase.retryId && (
            <button type="button" onClick={() => void retry(phase.retryId!, phase.name ?? "video")} className="inline-flex items-center gap-1 underline">
              <RotateCcw className="size-3" /> Retry
            </button>
          )}
        </div>
      )}
    </div>
  );
}
