import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { chatTool } from "./capabilities/chat-tool.ts";
import { RequestTime } from "./capabilities/contract.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { EXCERPT, ForeverNewsArchive, foreverNews } from "./capabilities/forever-news.ts";
import { itemSource, SOURCE_NAMES } from "./forever-news-rules.ts";
import { timeLabel } from "./forever-news-summary.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { D1Failed } from "./stores/d1.ts";
import { NewsStore } from "./stores/news-store.ts";

function archiveContext(now: string) {
  return Context.make(ForeverNewsArchive, {
    source: id => SOURCE_NAMES[itemSource(id)],
    published: timeLabel,
    read: (start, end, words, limit) => {
      const patterns = words.map(word => `%${word.replace(/[\\%_]/gu, "\\$&")}%`);

      return Effect.flatMap(NewsStore, store => store.searchArchive({ excerptLength: EXCERPT, start, end, patterns, limit }));
    },
  }).pipe(Context.add(RequestTime, { now }));
}

export function foreverNewsTool(now: string): ReadOnlyTextTool<Error | D1Failed, BotOperation> {
  return chatTool(foreverNews, archiveContext(now));
}
