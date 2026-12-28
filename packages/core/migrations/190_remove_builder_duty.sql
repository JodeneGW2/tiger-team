UPDATE members
SET duties = COALESCE(
  (
    SELECT json_group_array(
      CASE
        WHEN type IN ('object', 'array') THEN json(value)
        WHEN type = 'true' THEN json('true')
        WHEN type = 'false' THEN json('false')
        ELSE value
      END
      ORDER BY key
    )
    FROM json_each(members.duties)
    WHERE NOT (type = 'text' AND value = 'builder')
  ),
  '[]'
)
WHERE json_valid(duties) = 1
  AND json_type(duties) = 'array'
  AND EXISTS (
    SELECT 1
    FROM json_each(members.duties)
    WHERE type = 'text' AND value = 'builder'
  );

UPDATE applications
SET acceptance_duty = NULL
WHERE acceptance_duty = 'builder';
