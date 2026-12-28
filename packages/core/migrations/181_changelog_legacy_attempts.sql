-- Remove the migration-169 changelog cutoff snapshot.
-- The changelog reader checks bot_changelog_run at read time so a 4711e306
-- Worker run between migration apply and Worker upload still enters recovery.
DELETE FROM settings WHERE key = 'post_once_legacy_cutoff:changelog';
