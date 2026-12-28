import { isClassSlug, type ClassSlug } from "@tiger/core/seat-board";

export function normalizeClassList(items: readonly string[]): ClassSlug[] | null {
  const slugs: ClassSlug[] = [];

  for (const item of items) {
    const slug = item.trim().toLowerCase();

    if (!isClassSlug(slug)) return null;

    if (!slugs.includes(slug)) slugs.push(slug);
  }

  return slugs.length === 0 ? null : slugs;
}

export function parseClassOption(typed: string): ClassSlug[] | null {
  const items = typed.split(",");

  return items.some(item => item.trim().length === 0) ? null : normalizeClassList(items);
}
