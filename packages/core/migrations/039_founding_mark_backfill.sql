-- Founding Member is a mark, not a rank. Old founding-rank rows get the mark.
UPDATE members SET founding = 1 WHERE rank = 'founding' AND founding = 0;
