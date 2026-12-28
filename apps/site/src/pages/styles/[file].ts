import type { APIRoute, GetStaticPaths } from "astro";
import { siteCssHref } from "@tiger/ui";
import { siteCss } from "@tiger/ui/styles";

export const getStaticPaths: GetStaticPaths = () => [{ params: { file: siteCssHref.slice("/styles/".length) } }];

export const GET: APIRoute = () => new Response(siteCss, { headers: { "Content-Type": "text/css; charset=utf-8" } });
