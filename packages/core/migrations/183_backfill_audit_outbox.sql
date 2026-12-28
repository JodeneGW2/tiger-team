-- Add audit_outbox rows for pre-065 finished Discord admin requests that have none.
-- Requests without completed_at predate the bot log and keep no outbox row.
-- Lines use only fixed operation labels and phrases, not free-text payloads or stored replies.
-- Backfill only requests that are provably delivered (a legacy :post job with a non-empty result_ref)
-- or provably never claimed (no legacy :post job, no post_once_attempts row, and either no log job
-- with log_job_id NULL or an unclaimed created/enqueued parent log job with attempts = 0).
-- Leave in-flight, claimed, or unreceipted rows out of audit_outbox so the 4711e306 Worker and the
-- new Worker converge on the single legacy discord-admin-log:<message_id>:post job key.
WITH legacy_candidates AS (
  SELECT
    r.message_id,
    r.requester_id,
    r.operation,
    r.state,
    r.undo_of,
    r.completed_at,
    r.log_job_id,
    'discord-admin-log:' || r.message_id AS canonical_log_id
  FROM discord_admin_requests r
  WHERE r.state IN ('applied', 'failed')
    AND r.completed_at IS NOT NULL
    AND json_valid(r.operation) = 1
    AND json_type(r.operation, '$.steps') = 'array'
    AND NOT EXISTS (SELECT 1 FROM audit_outbox a WHERE a.request_id = r.message_id)
),
legacy_receipts AS (
  SELECT
    c.message_id,
    p.id AS job_id,
    COALESCE(p.finished_at, p.updated_at, c.completed_at) AS delivered_at,
    ROW_NUMBER() OVER (
      PARTITION BY c.message_id
      ORDER BY CASE WHEN p.state = 'done' THEN 0 ELSE 1 END, p.id
    ) AS rn
  FROM legacy_candidates c
  JOIN jobs p
    ON p.kind = 'raid_command_post'
    AND p.result_ref IS NOT NULL
    AND length(p.result_ref) > 0
    AND (
      p.id IN (c.canonical_log_id || ':post', c.log_job_id || ':post')
      OR p.job_key IN (c.canonical_log_id || ':post', c.log_job_id || ':post')
    )
),
legacy_requests AS (
  SELECT
    c.message_id,
    c.requester_id,
    c.operation,
    c.state,
    c.undo_of,
    c.completed_at,
    CASE WHEN c.undo_of IS NULL THEN 'change' ELSE 'undo' END AS kind,
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM bot_requests b
        JOIN dm_channels d ON d.channel_id = b.channel_id
        WHERE b.message_id = c.message_id
      ) THEN 1
      ELSE 0
    END AS from_dm,
    CASE
      WHEN EXISTS (SELECT 1 FROM discord_admin_steps st WHERE st.message_id = c.message_id) THEN 1
      ELSE 0
    END AS has_steps,
    rc.job_id,
    rc.delivered_at
  FROM legacy_candidates c
  LEFT JOIN legacy_receipts rc ON rc.message_id = c.message_id AND rc.rn = 1
  WHERE rc.job_id IS NOT NULL
    OR (
      NOT EXISTS (
        SELECT 1
        FROM jobs p
        WHERE p.id IN (c.canonical_log_id || ':post', c.log_job_id || ':post')
          OR p.job_key IN (c.canonical_log_id || ':post', c.log_job_id || ':post')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM post_once_attempts pa
        WHERE pa.job_key IN (c.canonical_log_id || ':post', c.log_job_id || ':post')
      )
      AND (
        (
          c.log_job_id IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM jobs l
            WHERE l.id = c.canonical_log_id OR l.job_key = c.canonical_log_id
          )
        )
        OR (
          EXISTS (
            SELECT 1
            FROM jobs l
            WHERE l.id = COALESCE(c.log_job_id, c.canonical_log_id)
              OR l.job_key = COALESCE(c.log_job_id, c.canonical_log_id)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM jobs l
            WHERE (l.id IN (c.canonical_log_id, c.log_job_id) OR l.job_key IN (c.canonical_log_id, c.log_job_id))
              AND NOT (l.state IN ('created', 'enqueued') AND l.attempts = 0)
          )
        )
      )
    )
),
request_steps AS (
  SELECT
    lr.*,
    CAST(s.key AS INTEGER) AS step_index,
    s.value AS step_json,
    CASE
      WHEN st.state = 'done' OR (lr.state = 'applied' AND lr.has_steps = 0) THEN 1
      ELSE 0
    END AS is_done,
    st.resource_id
  FROM legacy_requests lr
  JOIN json_each(lr.operation, '$.steps') s
  LEFT JOIN discord_admin_steps st
    ON st.message_id = lr.message_id AND st.step = CAST(s.key AS INTEGER)
  WHERE json_type(s.value) = 'object'
),
stopped_steps AS (
  SELECT
    message_id,
    CASE WHEN undo_of IS NOT NULL THEN MAX(step_index) ELSE MIN(step_index) END AS stopped_index
  FROM request_steps
  WHERE state = 'failed' AND is_done = 0
  GROUP BY message_id, undo_of
),
selected_steps AS (
  SELECT
    rs.*,
    CASE
      WHEN json_type(rs.step_json, '$.operation') = 'object' THEN json_extract(rs.step_json, '$.operation.kind')
      ELSE NULL
    END AS op_kind,
    CASE
      WHEN json_type(rs.step_json, '$.operation') = 'object' THEN 1
      ELSE 0
    END AS has_op,
    CASE
      WHEN json_type(rs.step_json, '$.owner') IS NOT NULL AND json_type(rs.step_json, '$.owner') <> 'null' THEN 1
      ELSE 0
    END AS has_owner,
    CASE WHEN rs.kind = 'undo' AND EXISTS (
      SELECT 1 FROM discord_admin_undo_effects u
      WHERE u.message_id = rs.message_id AND u.step = rs.step_index AND u.state = 'done'
    ) THEN 1 ELSE 0 END AS is_undone,
    (
      SELECT COUNT(*) FROM discord_admin_effects e
      WHERE e.message_id = rs.message_id AND e.step = rs.step_index AND e.state = 'applied'
    ) AS applied_count,
    (
      SELECT COUNT(*) FROM discord_admin_effects e
      WHERE e.message_id = rs.message_id AND e.step = rs.step_index AND e.state IN ('sending', 'uncertain')
    ) AS open_count,
    CASE WHEN EXISTS (
      SELECT 1 FROM discord_admin_effects e
      WHERE e.message_id = rs.message_id AND e.step = rs.step_index
        AND e.state = 'applied' AND json_extract(e.snapshot, '$.kind') IS NOT 'irreversible'
    ) THEN 1 ELSE 0 END AS is_reversible
  FROM request_steps rs
  LEFT JOIN stopped_steps ss ON ss.message_id = rs.message_id
  WHERE rs.is_done = 1 OR (rs.state = 'failed' AND rs.step_index = ss.stopped_index)
),
formatted AS (
  SELECT
    ss.message_id,
    ss.requester_id,
    ss.step_index,
    ss.kind,
    ss.completed_at,
    ss.job_id,
    ss.delivered_at,
    CASE
      WHEN ss.is_done = 1 THEN CASE WHEN ss.kind = 'change' OR ss.is_undone = 1 THEN 'applied' ELSE 'skipped' END
      WHEN ss.open_count > 0 THEN 'uncertain'
      ELSE 'failed'
    END AS result,
    CASE
      WHEN ss.is_done = 1 THEN CASE
        WHEN ss.kind = 'undo' THEN CASE WHEN ss.is_undone = 1 THEN 'undone' ELSE 'undo_skipped' END
        WHEN ss.op_kind IN ('channel_create', 'role_create') AND ss.applied_count > 0 AND ss.is_reversible = 0 THEN 'created_no_undo'
        WHEN ss.has_owner = 1 THEN 'role_choices_saved'
        ELSE 'settings_saved'
      END
      ELSE 'see_reply'
    END AS code,
    ss.is_done,
    ss.applied_count,
    ss.open_count,
    ss.from_dm,
    -- Match summaryOf in audit-outbox.ts with fixed labels and allowed enum values only.
    substr(
      CASE WHEN ss.has_op = 0 THEN 'Discord admin change' ELSE CASE ss.op_kind
        WHEN 'channel_permissions' THEN
          'Change channel permissions: ' || CASE
            WHEN json_type(ss.step_json, '$.operation.mode') = 'text'
              AND json_extract(ss.step_json, '$.operation.mode') IN ('allow', 'deny', 'reset')
              THEN json_extract(ss.step_json, '$.operation.mode')
            ELSE 'unknown'
          END
        WHEN 'channel_topic' THEN 'Set channel topic'
        WHEN 'channel_rename' THEN 'Rename channel'
        WHEN 'channel_create' THEN
          'Create ' || CASE
            WHEN json_type(ss.step_json, '$.operation.type') = 'text'
              AND json_extract(ss.step_json, '$.operation.type') IN ('text', 'announcement', 'voice', 'stage', 'forum', 'category')
              THEN json_extract(ss.step_json, '$.operation.type')
            ELSE 'unknown'
          END || ' channel'
        WHEN 'channel_move' THEN 'Move channel'
        WHEN 'channel_delete' THEN 'Delete channel'
        WHEN 'message_pin' THEN
          CASE WHEN json_extract(ss.step_json, '$.operation.mode') = 'pin' THEN 'Pin message' ELSE 'Unpin message' END
        WHEN 'role_create' THEN
          'Create role' || COALESCE(NULLIF(
            ' (' || substr(
              CASE WHEN json_type(ss.step_json, '$.operation.name') IS NOT NULL THEN ', name' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.color') IS NOT NULL THEN ', color' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.hoist') IS NOT NULL THEN ', hoist' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.mentionable') IS NOT NULL THEN ', mentionable' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.add_permissions') IS NOT NULL OR json_type(ss.step_json, '$.operation.remove_permissions') IS NOT NULL THEN ', permissions' ELSE '' END,
              3
            ) || ')',
            ' ()'
          ), '')
        WHEN 'role_update' THEN
          'Update role' || COALESCE(NULLIF(
            ' (' || substr(
              CASE WHEN json_type(ss.step_json, '$.operation.name') IS NOT NULL THEN ', name' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.color') IS NOT NULL THEN ', color' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.hoist') IS NOT NULL THEN ', hoist' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.mentionable') IS NOT NULL THEN ', mentionable' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.add_permissions') IS NOT NULL OR json_type(ss.step_json, '$.operation.remove_permissions') IS NOT NULL THEN ', permissions' ELSE '' END,
              3
            ) || ')',
            ' ()'
          ), '')
        WHEN 'role_delete' THEN 'Delete role'
        WHEN 'member_roles' THEN
          CASE
            WHEN json_extract(ss.step_json, '$.owner.kind') = 'member_create' THEN 'Create Member roster entry'
            WHEN json_extract(ss.step_json, '$.owner.kind') = 'character'
              AND json_type(ss.step_json, '$.owner.characterAfter') = 'object' THEN
              'Set main character: ' ||
              COALESCE(NULLIF(trim(replace(replace(CAST(json_extract(ss.step_json, '$.owner.characterAfter.class') AS TEXT), '|', ''), char(10), ' ')), ''), 'unknown') || ', ' ||
              COALESCE(NULLIF(trim(replace(replace(CAST(json_extract(ss.step_json, '$.owner.characterAfter.role') AS TEXT), '|', ''), char(10), ' ')), ''), 'unknown') || ', spec ' ||
              COALESCE(NULLIF(trim(replace(replace(CAST(json_extract(ss.step_json, '$.owner.characterAfter.spec') AS TEXT), '|', ''), char(10), ' ')), ''), 'unknown')
            WHEN json_extract(ss.step_json, '$.owner.kind') = 'rank' THEN 'Set member rank'
            WHEN json_extract(ss.step_json, '$.operation.mode') = 'give' THEN 'Give member role'
            ELSE 'Remove member role'
          END
        WHEN 'member_nickname' THEN 'Set member nickname'
        WHEN 'member_timeout' THEN
          CASE
            WHEN json_type(ss.step_json, '$.operation.minutes') = 'integer' AND json_extract(ss.step_json, '$.operation.minutes') = 0 THEN 'Remove member timeout'
            WHEN json_type(ss.step_json, '$.operation.minutes') = 'integer' THEN 'Time out member for ' || CAST(json_extract(ss.step_json, '$.operation.minutes') AS TEXT) || ' minutes'
            ELSE 'Time out member'
          END
        WHEN 'member_kick' THEN 'Kick member'
        WHEN 'member_ban' THEN 'Ban member'
        WHEN 'guild_settings' THEN
          'Change server settings' || COALESCE(NULLIF(
            ' (' || substr(
              CASE WHEN json_type(ss.step_json, '$.operation.name') IS NOT NULL THEN ', name' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.description') IS NOT NULL THEN ', description' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.system_channel') IS NOT NULL THEN ', system channel' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.afk_channel') IS NOT NULL THEN ', afk channel' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.verification_level') IS NOT NULL THEN ', verification level' ELSE '' END ||
              CASE WHEN json_type(ss.step_json, '$.operation.default_notifications') IS NOT NULL THEN ', default notifications' ELSE '' END,
              3
            ) || ')',
            ' ()'
          ), '')
        ELSE 'Discord admin change'
      END END,
      1,
      300
    ) AS summary,
    (
      SELECT group_concat(target_id, ', ')
      FROM (
        SELECT target_id
        FROM (
          SELECT json_extract(c.value, '$.id') AS target_id, 0 AS ord, CAST(c.key AS INTEGER) AS pos
          FROM json_each(CASE WHEN json_type(ss.step_json, '$.channels') = 'array' THEN json_extract(ss.step_json, '$.channels') ELSE '[]' END) c
          WHERE json_type(c.value) = 'object'
          UNION ALL
          SELECT json_extract(ro.value, '$.id') AS target_id, 1 AS ord, CAST(ro.key AS INTEGER) AS pos
          FROM json_each(CASE WHEN json_type(ss.step_json, '$.roles') = 'array' THEN json_extract(ss.step_json, '$.roles') ELSE '[]' END) ro
          WHERE json_type(ro.value) = 'object'
          UNION ALL
          SELECT json_extract(m.value, '$.id') AS target_id, 2 AS ord, CAST(m.key AS INTEGER) AS pos
          FROM json_each(CASE WHEN json_type(ss.step_json, '$.members') = 'array' THEN json_extract(ss.step_json, '$.members') ELSE '[]' END) m
          WHERE json_type(m.value) = 'object'
          UNION ALL
          SELECT ss.resource_id AS target_id, 3 AS ord, 0 AS pos
          WHERE ss.is_done = 1 AND ss.resource_id IS NOT NULL
        )
        WHERE typeof(target_id) = 'text'
          AND length(target_id) BETWEEN 17 AND 20
          AND target_id NOT GLOB '*[^0-9]*'
        GROUP BY target_id
        ORDER BY MIN(ord), MIN(pos)
        LIMIT 5
      )
    ) AS targets
  FROM selected_steps ss
)
INSERT OR IGNORE INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at, job_id, delivered_at)
SELECT
  f.message_id || ':' || f.step_index || ':' || f.kind,
  f.message_id,
  f.step_index,
  f.kind,
  f.result,
  f.message_id || '.' || f.step_index,
  substr(
    '<@' || f.requester_id || '> | ' ||
    CASE WHEN f.kind = 'undo' THEN 'Undo: ' ELSE '' END || f.summary || ' | ' ||
    CASE f.kind
      WHEN 'change' THEN CASE f.result
        WHEN 'applied' THEN 'Applied'
        WHEN 'failed' THEN 'Failed'
        WHEN 'uncertain' THEN 'Uncertain'
        ELSE 'Skipped'
      END
      ELSE CASE f.result
        WHEN 'applied' THEN 'Undo finished'
        WHEN 'failed' THEN 'Undo failed'
        WHEN 'uncertain' THEN 'Undo uncertain'
        ELSE 'Undo skipped'
      END
    END || ': ' ||
    CASE f.code
      WHEN 'settings_saved' THEN 'Discord settings saved.'
      WHEN 'role_choices_saved' THEN 'Role choices saved. Discord will match on the next role check.'
      WHEN 'created_no_undo' THEN 'Discord settings saved. The new channel or role was found again after a lost answer, and its first state is not known.'
      WHEN 'undone' THEN 'Old values restored.'
      WHEN 'undo_skipped' THEN 'Undo skipped this step.'
      ELSE 'See the reply in the request thread.'
    END ||
    CASE WHEN f.is_done = 0 AND f.applied_count > 0 THEN ' Some settings changed first.' ELSE '' END ||
    CASE WHEN f.is_done = 0 AND f.open_count > 0 THEN ' The result is not known. Check Discord.' ELSE '' END ||
    CASE WHEN f.is_done = 0 THEN ' Later changes did not run.' ELSE '' END ||
    CASE WHEN f.from_dm = 1 THEN ' Request came from a DM.' ELSE '' END ||
    ' | Code ' || f.code ||
    ' | Operation ' || f.message_id || '.' || f.step_index ||
    CASE WHEN f.targets IS NOT NULL AND f.targets <> '' THEN ' | Targets ' || f.targets ELSE '' END ||
    ' | Undo not available',
    1,
    1900
  ),
  f.completed_at,
  f.job_id,
  f.delivered_at
FROM formatted f;
