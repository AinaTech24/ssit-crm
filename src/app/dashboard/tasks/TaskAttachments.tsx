"use client";

/**
 * TaskAttachments — upload / list / download / delete files on a task.
 *
 * Thin wrapper over the shared implementation. Files go straight from the browser to storage
 * (up to 5 GB each); nothing is set per task.
 */

import { EntityAttachments, MAX_TASK_FILE_BYTES } from "@/components/common/EntityAttachments";

/** `onSentForApproval`: a marketing person's upload was sent to whoever assigned the task. */
export function TaskAttachments({ taskId, onSentForApproval }: { taskId: string; onSentForApproval?: () => void }) {
  return (
    <EntityAttachments
      basePath={`/api/tasks/${taskId}/attachments`}
      maxBytes={MAX_TASK_FILE_BYTES}
      direct
      onUploaded={(body) => {
        if (body?.submittedForApproval) onSentForApproval?.();
      }}
    />
  );
}
