INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
  ('400000000000000001', 'GM', 'gm', '[]', '2026-09-01T00:00:00Z'),
  ('400000000000000002', 'Officer', 'officer', '["raid_lead","loot","recruitment"]', '2026-09-01T00:00:00Z'),
  ('400000000000000003', 'Raider', 'raider', '[]', '2026-09-01T00:00:00Z'),
  ('400000000000000004', 'Trial', 'trial', '[]', '2026-09-01T00:00:00Z'),
  ('400000000000000005', 'Reserve', 'reserve', '[]', '2026-09-01T00:00:00Z'),
  ('400000000000000006', 'New Member', 'member', '[]', '2026-09-01T00:00:00Z');

INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES
  (1, '400000000000000002', 'Officer', 'Main', 'Warrior', 'Protection', 'tank', 1, NULL),
  (2, '400000000000000003', 'Raider', 'Main', 'Warrior', 'Protection', 'tank', 1, NULL),
  (3, '400000000000000004', 'Trial', 'Main', 'Mage', 'Frost', 'ranged', 1, NULL),
  (4, '400000000000000005', 'Reserve', 'Main', 'Rogue', 'Combat', 'melee', 1, NULL),
  (5, '400000000000000006', 'New', 'Main', 'Hunter', 'Marksmanship', 'ranged', 1, NULL);

INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title, discord_thread) VALUES
  (1, '2026-09-24T01:00:00Z', '2026-09-24T03:00:00Z', 'Future Instance', 20, 0, 'planned', 'Future Raid', NULL),
  (2, '2026-09-22T17:00:00Z', '2026-09-22T19:00:00Z', 'Live Instance', 20, 0, 'live', 'Live Raid', '500000000000000001'),
  (3, '2026-09-21T10:00:00Z', '2026-09-21T12:00:00Z', 'Finished Instance', 20, 0, 'done', 'Finished Raid', '500000000000000005');

INSERT INTO raid_bosses (raid_id, boss, position, status, pulls) VALUES
  (1, 'Boss One', 1, 'progress', 1),
  (2, 'Boss One', 1, 'progress', 2),
  (3, 'Boss One', 1, 'progress', 3);

INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES
  (1, '400000000000000003', 2, 'in', '2026-09-22T18:00:00Z'),
  (1, '400000000000000004', 3, 'in', '2026-09-22T18:00:00Z'),
  (1, '400000000000000005', 4, 'reserve', '2026-09-22T18:00:00Z'),
  (2, '400000000000000003', 2, 'in', '2026-09-22T18:00:00Z'),
  (2, '400000000000000004', 3, 'in', '2026-09-22T18:00:00Z');

INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id, set_by, set_at)
VALUES (2, 'Boss One', '400000000000000003', 'Interrupt lead', '500000000000000002', '400000000000000002', '2026-09-22T18:00:00Z');
INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at)
VALUES (2, 'Boss One', '500000000000000002', '500000000000000003', '2026-09-22T18:00:00Z', '2026-09-22T18:00:00Z');
INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at)
VALUES (2, '300000000000000004', '500000000000000004', 'https://docs.example/raid', '["https://docs.example/raid"]', '2026-09-22T18:00:00Z', '2026-09-22T18:00:00Z');

INSERT INTO kb_docs (id, title, source, audience, body_r2_key, version) VALUES
  ('public-guide', 'Public Guide', 'https://docs.example/public', 'public', 'public-guide', 1),
  ('member-guide', 'Member Guide', 'https://docs.example/member', 'members', 'member-guide', 1),
  ('officer-guide', 'Officer Guide', 'https://docs.example/officer', 'officers', 'officer-guide', 1);
INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, approved_by, created_at)
VALUES (1, 'Warrior', 'Protection', 'phase-1', 1, 'approved', 'public-guide', '400000000000000002', '2026-09-22T18:00:00Z');
INSERT INTO bis_items (list_id, slot, rank, item_id, item_name, item_url, source)
VALUES (1, 'shield', 1, 101, 'Bulwark Shield', 'https://items.example/101', 'Public Guide');
