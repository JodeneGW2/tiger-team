import type { SiteLink } from "@tiger/ui";
import { text } from "./copy.ts";

const ROUTES = ["/raiding", "/team", "/loot-system", "/addon"] as const;

const ALIASES = { "/roles": "/team" } as const;

export function siteLinks(copy: ReadonlyMap<string, string>, pathname = ""): SiteLink[] {
  const labels = text(copy, "links").split("|").map(value => value.trim());
  const path = pathname.replace(/\.html$/, "").replace(/\/$/, "");

  const links: SiteLink[] = ROUTES.map((href, index) => {
    const label = labels[index];

    if (label === undefined || label === "") {
      throw new Error(`The links copy entry has no label for ${href}`);
    }

    const prefixes = [href, ...Object.entries(ALIASES).filter(([, route]) => route === href).map(([alias]) => alias)];

    return { href, label, current: prefixes.some(prefix => path === prefix || path.startsWith(`${prefix}/`)) };
  });

  links.push({ href: "/events", label: "Events", current: path === "/events" });
  links.push({ href: "/apply", label: text(copy, "facts.apply.button"), current: path === "/apply" });

  return links;
}

export function notFoundLinks(copy: ReadonlyMap<string, string>): SiteLink[] {
  return siteLinks(copy).map(link => link.href === "/team" ? { ...link, label: "Back to the team" } : link);
}
