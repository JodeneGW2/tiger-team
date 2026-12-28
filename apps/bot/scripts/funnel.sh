#!/usr/bin/env bash
# Show the application funnel: how many drafts reached each step, from the
# Analytics Engine dataset the Worker writes (src/apply-funnel.ts).
#
#   npm run funnel            # last 30 days
#   npm run funnel -- 7       # last 7 days
#
# First log in with `npx --no-install cf auth login`.
set -euo pipefail

days=${1:-30}
[[ "$days" =~ ^[0-9]+$ ]] || { echo "Days must be a whole number." >&2; exit 1; }

query=$(mktemp)
trap 'rm -f "$query"' EXIT

# blob3 is the draft hash, so distinct blob3 values are drafts.
cat > "$query" <<SQL
SELECT blob1 AS step, blob2 AS question, double1 AS number, COUNT(DISTINCT blob3) AS drafts
FROM tiger_team_apply_funnel
WHERE timestamp > NOW() - INTERVAL '$days' DAY
GROUP BY step, question, number
ORDER BY number, step
FORMAT JSON
SQL

npx --no-install cf analytics-engine sql query --file "$query" 2>/dev/null \
  | node -e '
    let input = "";
    const fail = () => {
      process.stderr.write("Invalid Analytics Engine funnel response.\n");
      process.exit(1);
    };
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      let parsed;
      try {
        parsed = JSON.parse(input);
      } catch {
        fail();
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.data)) {
        fail();
      }
      const order = ["start", "answer", "stop_age", "stop_schedule", "discord", "sent"];
      const needsQuestion = new Set(["answer", "stop_age", "stop_schedule"]);
      const rows = [];
      for (const row of parsed.data) {
        if (row === null || typeof row !== "object" || Array.isArray(row)) fail();
        if (typeof row.step !== "string" || !order.includes(row.step)) fail();
        if (typeof row.question !== "string") fail();
        if (typeof row.number !== "number" || !Number.isSafeInteger(row.number) || row.number < 0) fail();
        if (needsQuestion.has(row.step) && (row.question === "" || row.number <= 0)) fail();
        const validDrafts = (typeof row.drafts === "number" && Number.isSafeInteger(row.drafts) && row.drafts >= 0)
          || (typeof row.drafts === "string" && /^(0|[1-9][0-9]*)$/u.test(row.drafts));
        if (!validDrafts) fail();
        rows.push(row);
      }
      rows.sort((a, b) => order.indexOf(a.step) - order.indexOf(b.step) || a.number - b.number);
      for (const row of rows) {
        const label = row.step === "answer" ? `answered Q${row.number} ${row.question}` : row.question ? `${row.step} at Q${row.number}` : row.step;
        console.log(`${String(row.drafts).padStart(5)}  ${label}`);
      }
    });
  '
