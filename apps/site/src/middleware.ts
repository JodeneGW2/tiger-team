import { defineMiddleware } from "astro:middleware";
import { markGuildName } from "@tiger/ui";

export const onRequest = defineMiddleware(async (_context, next) => {
  const response = await next();

  if (!response.headers.get("content-type")?.includes("text/html")) return response;

  return new Response(markGuildName(await response.text()), response);
});
