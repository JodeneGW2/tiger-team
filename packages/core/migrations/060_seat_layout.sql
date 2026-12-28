-- The GM's new raid layout: 20 raid seats (2 tanks, 5 healers, 8 melee, 5 ranged)
-- plus 6 reserves. Reserve quotas stay as they were.
UPDATE seat_targets SET raid_seats = 5 WHERE role IN ('healer', 'ranged');
UPDATE seat_targets SET raid_seats = 8 WHERE role = 'melee';
