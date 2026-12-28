import { compiledContent } from "../content/quartermaster-policy.md";
import { loadCopy } from "../lib/copy.ts";
import { buildSiteKnowledge } from "../lib/knowledge.ts";

export const prerender = true;

export async function GET(): Promise<Response> {
  const copy = await loadCopy();
  const knowledge = buildSiteKnowledge(copy, await compiledContent());

  return Response.json(knowledge);
}
