/** Safe to import from browser code (no server dependencies). */

/**
 * Largest video the CRM will take (2 GB). Above this the person uploads to Drive themselves and pastes the link.
 * Google Drive itself accepts far more; this keeps one upload from tying up the server for hours.
 */
export const MAX_DRIVE_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export const formatMb = (bytes: number) =>
  bytes >= 1024 * 1024 * 1024 ? `${(bytes / 1024 / 1024 / 1024).toFixed(1).replace(/.0$/, "")} GB` : `${Math.round(bytes / 1024 / 1024)} MB`;
