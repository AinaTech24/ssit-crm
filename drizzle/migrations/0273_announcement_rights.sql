-- Announcements get their own rights: announcement.add and announcement.edit.
--
-- Until now posting and changing a notice was fixed to owner / branch head. A
-- saved permission list (users.permissions) is an allow-list, so without this a
-- branch head who has one would lose what they could do yesterday.
-- Owners always pass and need nothing. Idempotent (@> guards).
UPDATE users
SET permissions = permissions || '["announcement.add"]'::jsonb
WHERE permissions IS NOT NULL
  AND jsonb_typeof(permissions) = 'array'
  AND jsonb_array_length(permissions) > 0
  AND 'branch_head' = ANY(roles)
  AND NOT permissions @> '["announcement.add"]'::jsonb;

UPDATE users
SET permissions = permissions || '["announcement.edit"]'::jsonb
WHERE permissions IS NOT NULL
  AND jsonb_typeof(permissions) = 'array'
  AND jsonb_array_length(permissions) > 0
  AND 'branch_head' = ANY(roles)
  AND NOT permissions @> '["announcement.edit"]'::jsonb;
