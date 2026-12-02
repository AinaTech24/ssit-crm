"use client";

/**
 * File attachments for any entity that exposes the standard attachment routes:
 *
 *   GET    <basePath>              → { attachments: [...] }
 *   POST   <basePath>              → multipart, repeated `files` field
 *   DELETE <basePath>/<id>
 *   GET    <basePath>/<id>/download
 *
 * Two modes, one look:
 *
 *   <AttachmentPicker>  — for a record that does not exist yet. Files are held
 *       in memory; the form uploads them with `uploadAttachments()` right after
 *       the record is created.
 *
 *   <EntityAttachments basePath>  — for a saved record. Files upload
 *       immediately and the list is loaded from the API.
 *
 * This was extracted from the meetings implementation when tasks needed the
 * same thing; meetings and tasks now share it rather than owning two copies
 * that drift. Bytes land in S3 (lib/storage/s3.ts), never in browser storage,
 * and downloads go through the authenticated proxy so the bucket stays private.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Paperclip, Upload, Trash, Download, FileText } from "lucide-react";
import { useToast } from "@/components/ui/Toast";
import { DownloadButton } from "@/components/common/SecureLinkButtons";

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // keep in sync with the API
export const MAX_MARKETING_ATTACHMENT_BYTES = 100 * 1024 * 1024; // marketing creatives (video, reel) — keep in sync with the API
/** Tasks: files go straight to storage, whose single-upload ceiling is 5 GB - far above 500 MB. */
export const MAX_TASK_FILE_BYTES = 5 * 1024 ** 3;
const MAX_FILES_PER_REQUEST = 20;
const MAX_BYTES_PER_REQUEST = 100 * 1024 * 1024;

const mbLabel = (bytes: number) => (bytes >= 1024 ** 3 ? `${+(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 / 1024)} MB`);
/** " Max 25 MB each." - or nothing when there is no limit. */
const maxText = (bytes: number) => (Number.isFinite(bytes) ? ` Max ${mbLabel(bytes)} each.` : "");

export type Attachment = {
  id: string;
  fileName: string;
  contentType: string | null;
  sizeBytes: number | null;
  uploaderName?: string | null;
  createdAt: string;
};

export function fmtSize(b: number | null | undefined): string {
  if (!b) return "";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * POSTs files to an attachment endpoint. Sent as ONE multipart request with a
 * repeated `files` field. Returns the created rows; throws with the API's
 * message so the caller can surface it.
 */
/** PUT one file straight to storage, reporting progress; retried if the network blips. */
function putToStorage(url: string, file: File, onPct: (n: number) => void): Promise<void> {
  const once = () =>
    new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url);
      xhr.setRequestHeader("content-type", file.type || "application/octet-stream");
      xhr.upload.onprogress = (e) => e.lengthComputable && onPct(Math.round((e.loaded / e.total) * 100));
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
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
    throw last instanceof Error ? last : new Error("Upload failed.");
  })();
}

/**
 * Files of ANY size: each goes straight from the browser to storage (`<basePath>/upload-url` gives the
 * address), then is registered with one JSON call. Nothing is limited by the CRM server.
 */
async function uploadDirect(
  basePath: string,
  files: File[],
  onResponse?: (body: any) => void,
  onProgress?: (pct: number, name: string) => void
): Promise<Attachment[]> {
  const registered: { key: string; fileName: string; contentType?: string }[] = [];
  for (const f of files) {
    const pre = await fetch(`${basePath}/upload-url`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fileName: f.name, contentType: f.type || "application/octet-stream" }),
    });
    const pj = await pre.json().catch(() => ({}));
    if (!pre.ok) throw new Error(pj?.error ?? "Could not start the upload");
    await putToStorage(pj.url, f, (pct) => onProgress?.(pct, f.name));
    registered.push({ key: pj.key, fileName: f.name, contentType: f.type || undefined });
  }
  const out: Attachment[] = [];
  for (let i = 0; i < registered.length; i += MAX_FILES_PER_REQUEST) {
    const res = await fetch(basePath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ files: registered.slice(i, i + MAX_FILES_PER_REQUEST) }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j?.error ?? "Upload failed");
    onResponse?.(j);
    out.push(...(j.attachments ?? (j.attachment ? [j.attachment] : [])));
  }
  return out;
}

export async function uploadAttachments(
  basePath: string,
  files: File[],
  onResponse?: (body: any) => void,
  opts?: { direct?: boolean; onProgress?: (pct: number, name: string) => void }
): Promise<Attachment[]> {
  if (files.length === 0) return [];
  if (opts?.direct) return uploadDirect(basePath, files, onResponse, opts.onProgress);
  const out: Attachment[] = [];
  // Chunked so a long pick never trips the per-request file cap, and so a few
  // large videos are not buffered by the server in one request.
  const batches: File[][] = [];
  let cur: File[] = [];
  let curBytes = 0;
  for (const f of files) {
    if (cur.length && (cur.length >= MAX_FILES_PER_REQUEST || curBytes + f.size > MAX_BYTES_PER_REQUEST)) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += f.size;
  }
  if (cur.length) batches.push(cur);
  for (const batch of batches) {
    const fd = new FormData();
    for (const f of batch) fd.append("files", f);
    const res = await fetch(basePath, { method: "POST", body: fd });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j?.error ?? "Upload failed");
    onResponse?.(j);
    out.push(...(j.attachments ?? (j.attachment ? [j.attachment] : [])));
  }
  return out;
}

/** Shared chrome: header with an Upload button + a drag-and-drop surface. */
function DropZone({
  label,
  busy,
  onFiles,
  children,
}: {
  label: string;
  busy: boolean;
  onFiles: (files: File[]) => void;
  children: React.ReactNode;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  const handle = useCallback(
    (list: FileList | null) => {
      const files = Array.from(list ?? []);
      if (files.length) onFiles(files);
      if (inputRef.current) inputRef.current.value = "";
    },
    [onFiles]
  );

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-foreground/80 flex items-center gap-1.5">
          <Paperclip className="size-3.5" /> {label}
        </h4>
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={busy}
          className="btn-secondary text-[11px] px-2 py-1 inline-flex items-center gap-1.5"
        >
          {busy ? <Loader2 className="size-3 animate-spin" /> : <Upload className="size-3" />}
          {busy ? "Uploading…" : "Add files"}
        </button>
        {/* `multiple` covers both asks: pick one file, or pick several. */}
        <input ref={inputRef} type="file" multiple className="hidden" onChange={(e) => handle(e.target.files)} />
      </div>

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          handle(e.dataTransfer.files);
        }}
        className={`rounded-lg border border-dashed px-3 py-2.5 transition-colors ${
          over ? "border-brand-cyan bg-brand-cyan-light/60" : "border-border bg-secondary/30"
        }`}
      >
        {children}
      </div>
    </div>
  );
}

function Row({
  name,
  size,
  meta,
  onRemove,
  download,
}: {
  name: string;
  size: number | null | undefined;
  meta?: string | null;
  onRemove: () => void;
  download?: { url: string; filename: string };
}) {
  return (
    <li className="group flex items-center gap-2 rounded-md border border-border/70 bg-card px-2.5 py-1.5">
      <FileText className="size-3.5 text-muted-foreground shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium truncate">{name}</div>
        <div className="text-[10px] text-muted-foreground">
          {fmtSize(size)}
          {meta ? ` · ${meta}` : ""}
        </div>
      </div>
      {download && (
        <DownloadButton
          url={download.url}
          filename={download.filename}
          className="p-1 rounded text-muted-foreground hover:text-brand-cyan-deep"
          ariaLabel="Download"
        >
          <Download className="size-3.5" />
        </DownloadButton>
      )}
      <button
        type="button"
        onClick={onRemove}
        className="p-1 rounded text-muted-foreground/60 hover:text-destructive opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
        aria-label={`Remove ${name}`}
      >
        <Trash className="size-3.5" />
      </button>
    </li>
  );
}

/* ───────────────────────── Create form (staged) ───────────────────────── */

/**
 * File picker for a record that does not exist yet. The parent owns the list
 * and uploads it once the record is created.
 */
export function AttachmentPicker({
  files,
  onChange,
  disabled,
  label = "Attachments",
  hint,
  maxBytes = MAX_ATTACHMENT_BYTES,
}: {
  files: File[];
  onChange: (files: File[]) => void;
  disabled?: boolean;
  label?: string;
  hint?: string;
  /** Per-file ceiling; defaults to 25 MB. */
  maxBytes?: number;
}) {
  const hintText = hint ?? `Drop files here — or use “Add files”. They upload when the record is saved.${maxText(maxBytes)}`;
  const toast = useToast();

  function add(picked: File[]) {
    const ok: File[] = [];
    for (const f of picked) {
      if (f.size > maxBytes) {
        toast.error(`"${f.name}" exceeds ${mbLabel(maxBytes)}`);
        continue;
      }
      // Same name + size + mtime twice in one pick is a duplicate, not two docs.
      const dupe = files.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified);
      if (!dupe) ok.push(f);
    }
    if (ok.length) onChange([...files, ...ok]);
  }

  return (
    <DropZone label={`${label}${files.length ? ` (${files.length})` : ""}`} busy={!!disabled} onFiles={add}>
      {files.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">{hintText}</p>
      ) : (
        <ul className="space-y-1.5">
          {files.map((f, i) => (
            <Row
              key={`${f.name}-${f.size}-${f.lastModified}-${i}`}
              name={f.name}
              size={f.size}
              meta="ready to upload"
              onRemove={() => onChange(files.filter((_, x) => x !== i))}
            />
          ))}
        </ul>
      )}
    </DropZone>
  );
}

/* ─────────────────────── Saved record (live upload) ─────────────────────── */

/** Upload / list / download / delete documents on a saved record. */
export function EntityAttachments({
  basePath,
  label = "Attachments",
  readOnly,
  maxBytes = MAX_ATTACHMENT_BYTES,
  onUploaded,
  direct,
}: {
  /** e.g. `/api/tasks/<id>/attachments` — no trailing slash. */
  basePath: string;
  label?: string;
  readOnly?: boolean;
  /** Per-file ceiling; defaults to 25 MB. */
  maxBytes?: number;
  /** Called with each upload response body (tasks use it to learn the file was sent for approval). */
  onUploaded?: (body: any) => void;
  /** Send each file straight to storage (any size) instead of through the CRM server. */
  direct?: boolean;
}) {
  const toast = useToast();
  const [items, setItems] = useState<Attachment[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetch(basePath)
      .then((r) => r.json())
      .then((j) => {
        if (alive) setItems(Array.isArray(j.attachments) ? j.attachments : []);
      })
      .catch(() => {
        if (alive) setItems([]);
      });
    return () => {
      alive = false;
    };
  }, [basePath]);

  async function upload(picked: File[]) {
    const ok = picked.filter((f) => {
      if (f.size > maxBytes) {
        toast.error(`"${f.name}" exceeds ${mbLabel(maxBytes)}`);
        return false;
      }
      return true;
    });
    if (ok.length === 0) return;
    setBusy(true);
    try {
      let sentForApproval = false;
      const created = await uploadAttachments(
        basePath,
        ok,
        (body) => {
          if (body?.submittedForApproval) sentForApproval = true;
          onUploaded?.(body);
        },
        { direct, onProgress: (pct, name) => setProgress(`${name} - ${pct}%`) }
      );
      setItems((prev) => [...created, ...(prev ?? [])]);
      toast.success(
        sentForApproval
          ? "File attached and sent for approval"
          : created.length === 1 ? "File attached" : `${created.length} files attached`
      );
    } catch (e: any) {
      toast.error(e?.message ?? "Upload failed");
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  async function remove(id: string) {
    const prev = items;
    setItems((it) => (it ?? []).filter((x) => x.id !== id));
    try {
      const res = await fetch(`${basePath}/${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error();
    } catch {
      setItems(prev ?? []);
      toast.error("Couldn't delete the file");
    }
  }

  const count = items?.length ?? 0;

  return (
    <DropZone label={`${label}${count ? ` (${count})` : ""}`} busy={busy} onFiles={readOnly ? () => {} : upload}>
      {progress && (
        <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Loader2 className="size-3 animate-spin" /> Sending {progress}. Keep this page open until it finishes.
        </div>
      )}
      {items == null ? (
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" /> Loading…
        </div>
      ) : items.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">
          No documents yet. Drop files here or use “Add files”.{maxText(maxBytes)}
        </p>
      ) : (
        <ul className="space-y-1.5">
          {items.map((a) => (
            <Row
              key={a.id}
              name={a.fileName}
              size={a.sizeBytes}
              meta={a.uploaderName ?? null}
              onRemove={() => remove(a.id)}
              download={{ url: `${basePath}/${a.id}/download`, filename: a.fileName }}
            />
          ))}
        </ul>
      )}
    </DropZone>
  );
}
