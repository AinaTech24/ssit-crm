-- Files uploaded to Google Drive from the content library can be shared as "anyone with the link"
-- (so they preview in the library and can be sent to clients). The choice is kept with the upload
-- so a retry does the same.
ALTER TABLE drive_uploads ADD COLUMN IF NOT EXISTS share_public boolean NOT NULL DEFAULT false;

-- Direct uploads: the browser sends the file straight to Google Drive (nothing is stored in the CRM) over a
-- one-off resumable-upload address the CRM obtains for it. Kept here until the upload is confirmed.
ALTER TABLE drive_uploads ADD COLUMN IF NOT EXISTS session_url text;
