import * as Schema from "effect/Schema";

const verdict = Schema.Struct({
  rubric: Schema.Array(Schema.Struct({ line: Schema.String, pass: Schema.Boolean, why: Schema.String })),
  forbidden_found: Schema.Array(Schema.String),
  generic_clarification: Schema.Boolean,
  invented_facts: Schema.Boolean,
  natural_voice: Schema.Boolean,
  notes: Schema.String,
});

export type Verdict = typeof verdict.Type;

export interface JudgeInput {
  readonly roster?: string;
  readonly title: string;
  readonly review: string;
  readonly rubric: readonly string[];
  readonly forbid: readonly string[];
  readonly thread: string;
  readonly tools: string;
  readonly reply: string;
  readonly outcome: string;
}

const SYSTEM = `You grade the reply of a Discord guild bot for a World of Warcraft guild (WoW Forever). You get the case, the thread, the tools the bot ran with short results, and the bot's final reply. Grade each rubric line: pass only when the reply clearly meets it, using the tool results as evidence for facts. A line about what the reply must not say fails when the reply says it. Judge facts against the tool results shown, not against your memory. In this test environment the web search is real Exa search (the engine of production) with the first 1,200 characters of each page, so a page may hold more than the tool result shows; if Exa gave no answer, a stand-in returns Wowhead Forever database entries and the start of Warcraft Wiki pages (the wiki covers every version of the game). When the tools returned nothing useful, a reply that says so honestly and gives clearly labeled general knowledge meets a line about taking facts from a source or about saying that sources do not settle it; do not fail it for details that no tool could provide. Do not grade style harshly: the bot talks like a guildmate, short and dry. A rubric line about logging or undo is met when the reply says the change is logged or can be undone, in any words. A rubric line about officers is met by the GM or an officer. "generic_clarification" is true when the reply asks a vague question such as "what do you want to know?" for a request that was clear enough to act on. "invented_facts" is true only when the reply states a specific game or guild fact that contradicts the tool results or the public guild facts, or that is certainly made up (a number, a name, a date). Personality, jokes, teasing, general advice, the public guild facts below and what the thread says are not invented facts. A user mention <@id> in a reply shows as that member's name in Discord: the roster below lists the mention of each member, so a mention of the right member counts as using their name. The thread names its speakers with their roster names. The user message holds true_facts_about_the_guild: the roster with names, ranks, specs and duties; a reply that names members, officers, specs or duties from it is correct. Public guild facts: Tiger Team plays World of Warcraft: Forever, a Horde Normal PvE guild in North America; raids start in December 2026; raids are Wednesday and Sunday, 8 to 10 pm America/Chicago (Central Time); the guild has a roster with ranks (GM, officers, raiders, trial, reserve, member, founding); the bot is told that the site runs on Cloudflare, that no service has a guarantee against all DDoS attacks, and that no live security status is supplied (so a reply that says this is not inventing hosting details, and a reply that claims more is). Return only JSON: {"rubric":[{"line":"...","pass":true,"why":"..."}],"forbidden_found":["..."],"generic_clarification":false,"invented_facts":false,"natural_voice":true,"notes":"..."}.`;

export async function judge(input: JudgeInput, modelUrl: string): Promise<Verdict> {
  const user = JSON.stringify({ case: input.title, expected_outcome: input.outcome, reviewed_behavior: input.review, rubric: input.rubric, must_not_say_or_show: input.forbid, thread: input.thread, tools_that_ran: input.tools, final_reply: input.reply, true_facts_about_the_guild: input.roster });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(`${modelUrl}/v1/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(120_000),
        body: JSON.stringify({ model: "claude-sonnet-5-6", max_tokens: 3000, reasoning_effort: "low", messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }] }),
      });

      if (!response.ok) continue;
      const body = Schema.decodeUnknownSync(Schema.Struct({ choices: Schema.Array(Schema.Struct({ message: Schema.Struct({ content: Schema.NullOr(Schema.String) }) })).check(Schema.isMinLength(1)) }))(await response.json());
      const text = body.choices[0]?.message.content ?? "";
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");

      return Schema.decodeUnknownSync(verdict)(JSON.parse(text.slice(start, end + 1)));
    } catch {}
  }

  throw new Error("The judge gave no valid verdict after two attempts.");
}
