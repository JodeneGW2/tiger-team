export const RAID_RANKS: ReadonlySet<string> = new Set(["gm", "officer", "raider", "founding", "trial", "reserve"]);

export const RAID_RANK_SQL = [...RAID_RANKS].map(rank => `'${rank}'`).join(",");

export const READ_ACTIVE_MEMBER_RANK_SQL = "SELECT rank FROM members WHERE id = ? AND left_at IS NULL";
