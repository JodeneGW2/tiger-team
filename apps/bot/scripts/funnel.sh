#!/usr/bin/env bash
# Show the application funnel: how many drafts reached each step, from the
# Analytics Engine dataset the Worker writes (src/apply-funnel.ts).
#
#   npm run funnel            # last 30 days
#   npm run funnel -- 7       # last 7 days
#
# Requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment.
set -euo pipefail

days=${1:-30}
[[ "$days" =~ ^[0-9]+$ ]] || { echo "Days must be a whole number." >&2; exit 1; }

if [[ -z "${CLOUDFLARE_ACCOUNT_ID:-}" || -z "${CLOUDFLARE_API_TOKEN:-}" ]]; then
  echo "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required." >&2
  exit 1
fi

if [[ ! "$CLOUDFLARE_ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]]; then
  echo "Invalid CLOUDFLARE_ACCOUNT_ID." >&2
  exit 1
fi

# blob3 is the draft hash, so distinct blob3 values are drafts.
node --input-type=module -e '
  import { readFileSync } from "node:fs";

  const accountId = process.env["CLOUDFLARE_ACCOUNT_ID"];
  const apiToken = process.env["CLOUDFLARE_API_TOKEN"];
  const sql = readFileSync(0, "utf8");

  const fail = (message) => {
    process.stderr.write(message + "\n");
    process.exit(1);
  };

  let response;
  try {
    response = await fetch(
      "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/analytics_engine/sql",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: "Bearer " + apiToken,
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: sql,
      },
    );
  } catch {
    fail("Analytics Engine query failed.");
  }

  if (!response.ok) {
    fail("Analytics Engine query failed (HTTP " + response.status + ").");
  }

  const MAX_RESPONSE_BYTES = 1_048_576;
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && (!/^[0-9]+$/u.test(contentLength.trim()) || Number(contentLength.trim()) > MAX_RESPONSE_BYTES)) {
    fail("Invalid Analytics Engine funnel response.");
  }

  let bodyText = "";
  try {
    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let totalBytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          fail("Invalid Analytics Engine funnel response.");
        }
        bodyText += decoder.decode(value, { stream: true });
      }
      bodyText += decoder.decode();
    } else {
      bodyText = await response.text();
      if (Buffer.byteLength(bodyText, "utf8") > MAX_RESPONSE_BYTES) {
        fail("Invalid Analytics Engine funnel response.");
      }
    }
  } catch {
    fail("Invalid Analytics Engine funnel response.");
  }

  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    fail("Invalid Analytics Engine funnel response.");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.data)) {
    fail("Invalid Analytics Engine funnel response.");
  }

  const order = ["start", "answer", "stop_age", "stop_schedule", "discord", "sent"];
  const needsQuestion = new Set(["answer", "stop_age", "stop_schedule"]);
  const rows = [];

  for (const row of parsed.data) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) fail("Invalid Analytics Engine funnel response.");
    if (typeof row.step !== "string" || !order.includes(row.step)) fail("Invalid Analytics Engine funnel response.");
    if (typeof row.question !== "string" || !/^[A-Za-z0-9_-]*$/u.test(row.question)) fail("Invalid Analytics Engine funnel response.");
    if (typeof row.number !== "number" || !Number.isSafeInteger(row.number) || row.number < 0) fail("Invalid Analytics Engine funnel response.");
    if (needsQuestion.has(row.step) && (row.question === "" || row.number <= 0)) fail("Invalid Analytics Engine funnel response.");
    const validDrafts = (typeof row.drafts === "number" && Number.isSafeInteger(row.drafts) && row.drafts >= 0)
      || (typeof row.drafts === "string" && /^(0|[1-9][0-9]*)$/u.test(row.drafts));
    if (!validDrafts) fail("Invalid Analytics Engine funnel response.");
    rows.push(row);
  }

  rows.sort((a, b) => order.indexOf(a.step) - order.indexOf(b.step) || a.number - b.number);

  for (const row of rows) {
    const label = row.step === "answer" ? "answered Q" + row.number + " " + row.question : row.question ? row.step + " at Q" + row.number : row.step;
    console.log(String(row.drafts).padStart(5) + "  " + label);
  }
' <<SQL
SELECT blob1 AS step, blob2 AS question, double1 AS number, COUNT(DISTINCT blob3) AS drafts
FROM tiger_team_apply_funnel
WHERE timestamp > NOW() - INTERVAL '$days' DAY
GROUP BY step, question, number
ORDER BY number, step
FORMAT JSON
SQL
