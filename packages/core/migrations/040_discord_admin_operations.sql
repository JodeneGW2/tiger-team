-- Keep each step durable so retries do not repeat completed changes.
CREATE TABLE discord_admin_steps (
  message_id TEXT NOT NULL REFERENCES discord_admin_requests(message_id),
  step INTEGER NOT NULL,
  resource_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('running', 'done')),
  PRIMARY KEY (message_id, step)
);

-- Explicit Discord class and raid-role choices are owned by D1, like the main character.
CREATE TABLE member_discord_role_overrides (
  member_id TEXT NOT NULL REFERENCES members(id),
  role_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('give', 'remove')),
  set_by TEXT NOT NULL REFERENCES members(id),
  set_at TEXT NOT NULL,
  PRIMARY KEY (member_id, role_id)
);
ALTER TABLE member_role_sync ADD COLUMN role_overrides TEXT NOT NULL DEFAULT '[]';

-- Keep cards that were signed before the new plan format.
UPDATE discord_admin_requests SET operation = json_object('kind', 'operations', 'steps', json_array(json_object(
  'operation', json_object('kind', 'channel_permissions',
    'channels', json((SELECT json_group_array(json_extract(value, '$.name')) FROM json_each(operation, '$.channels'))),
    'roles', json((SELECT json_group_array(json_extract(value, '$.name')) FROM json_each(operation, '$.roles'))),
    'members', json('[]'), 'permissions', json_extract(operation, '$.permissions'), 'mode', json_extract(operation, '$.mode')),
  'channels', json_extract(operation, '$.channels'), 'roles', json_extract(operation, '$.roles'), 'members', json('[]')
))) WHERE json_extract(operation, '$.kind') = 'channel_permissions';
UPDATE discord_admin_requests SET operation = json_object('kind', 'operations', 'steps', json_array(json_object(
  'operation', json_object('kind', 'channel_topic', 'channel', json_extract(operation, '$.channel.name'), 'topic', json_extract(operation, '$.topic')),
  'channels', json_array(json_extract(operation, '$.channel')), 'roles', json('[]'), 'members', json('[]')
))) WHERE json_extract(operation, '$.kind') = 'channel_topic';
UPDATE discord_admin_requests SET operation = json_object('kind', 'operations', 'steps', json_array(json_object(
  'operation', json_object('kind', 'member_roles', 'member', json_extract(operation, '$.member.display_name'), 'role', 'Member', 'mode', 'give'),
  'channels', json('[]'), 'roles', json('[]'), 'members', json_array(json_object('id', json_extract(operation, '$.member.id'), 'name', json_extract(operation, '$.member.display_name'))),
  'owner', json_object('kind', 'rank', 'before', json_extract(operation, '$.member'), 'rank', json_extract(operation, '$.rank'), 'founding', json_extract(operation, '$.founding'))
))) WHERE json_extract(operation, '$.kind') = 'member_roles';
