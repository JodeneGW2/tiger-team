-- Guild work orders. A member asks the guild to craft a recipe that a current
-- member's shared in-game scan lists (addon_learned_recipes). The order moves
-- through open, claimed, ready and completed. The requester can cancel it, and
-- an order that nobody moves on expires. D1 is the authority: every change is
-- one guarded conditional UPDATE, so only one crafter can claim an order.
--
-- request_key makes a retry safe: the same source, requester and key write the
-- order once and read it again. The recipe columns are a snapshot of the
-- catalog entry that the order was started from.
CREATE TABLE guild_work_orders (
  id                TEXT PRIMARY KEY,
  request_key       TEXT NOT NULL UNIQUE,
  requester_id      TEXT NOT NULL REFERENCES members(id),
  target_member_id  TEXT REFERENCES members(id),
  crafter_id        TEXT REFERENCES members(id),
  profession        TEXT NOT NULL,
  recipe_key        TEXT NOT NULL,
  recipe_name       TEXT NOT NULL,
  item_name         TEXT,
  item_id           INTEGER CHECK (item_id IS NULL OR item_id > 0),
  recipe_id         INTEGER CHECK (recipe_id IS NULL OR recipe_id > 0),
  quantity          INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  materials         TEXT NOT NULL CHECK (materials IN ('have', 'partial', 'none')),
  note              TEXT,
  state             TEXT NOT NULL CHECK (state IN ('open', 'claimed', 'ready', 'completed', 'cancelled', 'expired')),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  claimed_at        TEXT,
  ready_at          TEXT,
  closed_at         TEXT,
  expires_at        TEXT NOT NULL,
  CHECK (target_member_id IS NULL OR target_member_id <> requester_id),
  CHECK (state <> 'claimed' AND state <> 'ready' OR crafter_id IS NOT NULL),
  CHECK (state <> 'completed' AND state <> 'cancelled' AND state <> 'expired' OR closed_at IS NOT NULL)
);

CREATE INDEX idx_guild_work_orders_state ON guild_work_orders(state, created_at, id);
CREATE INDEX idx_guild_work_orders_requester ON guild_work_orders(requester_id, created_at, id);
CREATE INDEX idx_guild_work_orders_crafter ON guild_work_orders(crafter_id, created_at, id);
CREATE INDEX idx_guild_work_orders_expiry ON guild_work_orders(expires_at) WHERE state IN ('open', 'claimed');
