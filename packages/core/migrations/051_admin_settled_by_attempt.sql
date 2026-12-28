-- Stage C executor boundary (design brief 2026-10-09-clef-routes-wiring): the
-- executor's own, token-held settlement of a proposal-owned admin row is marked
-- in the same statement that settles it. Maintenance and attempt-limit
-- failures leave it NULL, so a repair never reads them as the execution's own
-- evidence; result wording is never authority.
ALTER TABLE discord_admin_requests ADD COLUMN settled_by_attempt TEXT;
