-- Add explicit scope "raid" to pre-143 live_pull_analysis jobs that omitted scope.
UPDATE jobs
SET payload = json_set(payload, '$.scope', 'raid')
WHERE kind = 'live_pull_analysis'
  AND json_valid(payload) = 1
  AND json_type(payload) = 'object'
  AND json_type(payload, '$.scope') IS NULL
  AND (
    (json_type(payload, '$.report') = 'text' AND json_type(payload, '$.fight') = 'integer')
    OR json_type(payload, '$.night') = 'integer'
  );

-- Clear pre-2.33.0 live_pulls.message_ref rows that stored the job id instead of "<channel>:<message>".
-- The Discord message id was never written to D1 for those rows.
UPDATE live_pulls
SET message_ref = NULL
WHERE message_ref GLOB 'live-pull:*';
