"use client";

/**
 * TaskAttachments — upload / list / download / delete files on a task.
 *
 * Thin wrapper over the shared implementation. Files of ANY size go straight from the browser to
 * storage (no limit of ours); nothing is set per task.
 */

import { EntityAttachments } from "@/components/common/EntityAttachments";

/** `onSentForApproval`: a marketing person's upload was sent to whoever assigned the task. */
export function TaskAttachments({ taskId, onSentForApproval }: { taskId: string; onSentForApproval?: () => void }) {
  return (
    <EntityAttachments
      basePath={`/api/tasks/${taskId}/attachments`}
      maxBytes={Infinity}
      direct
      onUploaded={(body) => {
        if (body?.submittedForApproval) onSentForApproval?.();
      }}
    />
  );
}
