import { roleGroups } from "../lib/roles.ts";

export const prerender = true;

const paths = ["/", "/raiding", "/team", "/loot-system", "/loot-system/rules", "/privacy", "/terms", ...roleGroups.flat().map(role => `/roles/${role}`)];

export function GET(): Response {
  const urls = paths.map(path => `<url><loc>https://tigerteam.gg${path}</loc></url>`).join("");

  return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`, { headers: { "content-type": "application/xml" } });
}
