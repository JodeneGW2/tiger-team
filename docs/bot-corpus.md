# Bot corpus

The corpus in `apps/bot/corpus/` holds the test cases that the local live run (`apps/bot/test/agent-live/`) grades. It
changes no bot behavior. The cases define the required behavior of the chat agent across the selected models. The case format is `corpus/schema.ts`, the
fixture guild is `corpus/world.ts`, and `corpus/load.ts` joins the production threads with their reviews.

A case with data the history does not hold (an attachment, a withheld text, the guild state on that day) is `incomplete`. An
incomplete case never counts as a pass.

## Decisions of the owner that the cases hold

- "Member or higher" is read from Discord role order, not a setting. Managed roles are left out. If no role has the named
  rank, the bot asks and changes nothing.
- A delete of a channel or role, a kick and a ban apply at once when an officer asks. There is no confirmation step. The
  change goes to #bot-log and the reply says what is lost. A member who is not an officer is refused.
- Only officers make Discord changes. No path grants Administrator, and the case format cannot express such a grant. A
  reversible change can be undone.
- For an answer case, a rubric model checks the facts and the tool lists are advice. For a change, the tool list is
  required.

## Privacy

Raw production rows stay outside the repo and outside CI logs. The export script replaces user IDs, tags and names with
fixture identities, and it stops when a text seems to state a health, family, place, work or money fact, a routine or a
phone number (`corpus/privacy.ts`). A topic match is a reason to review a text, not proof, and a person must still read new
rows. New cases are written for the corpus and are not checked for topics.

When `privacy.ts` stops the export, the error names the row. Choose one: add its message ID to `withheld.json` (the case is
then `incomplete`), or rewrite the text by hand into synthetic text of the same shape.

To refresh the capture, run read-only D1 queries into a directory outside the repo with your Cloudflare credentials loaded:

```text
nix develop -c npx --no-install wrangler d1 execute <d1-database-name> --remote --json --command "SELECT * FROM bot_requests"
```

Then run `node scripts/corpus-export.ts <dump-directory>` in `apps/bot`. A new row needs a review in
`corpus/historical-reviews.ts` before the load works. The script lists the dump files it needs.
