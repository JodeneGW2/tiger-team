import { readFileSync } from "node:fs";
import { copyKey, matchLootCopies, nextLegendaryCandidate, type ChainCandidate } from "../src/legendary-walk.ts";
import { expectedOffer } from "./legendary-oracle.ts";

function list(entries: readonly string[]): string {
  return `{${entries.join(",")}}`;
}

function row(fields: Readonly<Record<string, string>>): string {
  return list(Object.entries(fields).map(([key, value]) => `${key}=${value}`));
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

const regressions = readFileSync(new URL("../../../addon/test/legendary-seeds.txt", import.meta.url), "utf8")
  .split("\n").map(line => line.trim()).filter(line => /^\d+$/u.test(line)).map(Number);

const seeds = [...new Set([...regressions, ...Array.from({ length: 1024 }, (_, index) => index + 1)])];

function vector(seed: number) {
  let state = seed;

  const draw = (limit: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;

    return Math.floor(state / (2 ** 32) * limit);
  };

  const prefix = ["Alder", "Birch", "Cedar", "Elm", "Fir", "Hazel", "Maple", "Pine"];

  const members: ChainCandidate[] = prefix.map((main, index) => ({
    memberId: `m${index + 1}`, main, position: index + 1, tier: draw(3) === 0 ? "recruit" : "qualified",
    interested: draw(5) !== 0, eligible: draw(5) !== 0, holder: draw(10) === 0, unresolved: draw(10) === 0,
  }));

  const roster = new Map<string, "online" | "offline">();
  const lootable = new Set<string>();
  const possession = new Set<string>();
  const declined = new Set<string>();

  for (const member of members) {
    if (draw(5) !== 0) roster.set(member.main, draw(4) === 0 ? "offline" : "online");

    if (draw(3) === 0) lootable.add(member.main);

    if (draw(6) === 0) possession.add(member.memberId);

    if (draw(3) === 0) declined.add(member.memberId);
  }

  const count = draw(3) + 1;
  const source = draw(9) === 0 ? null : `Creature-${seed}`;
  const duplicate = count > 1 && draw(10) === 0;
  const slots = Array.from({ length: count }, (_, index) => duplicate && index === 0 ? 2 : index + 1);
  const match = matchLootCopies(512, source, 266151, slots, []);
  const held = source === null || duplicate;

  if ((match.kind === "held") !== held) throw new Error(`Seed ${seed}: copy matcher disagrees with the oracle`);

  const expected: { key: string; offers: string[]; passes: string[]; winner: string; state: string }[] = [];
  const takers = new Set<string>();

  if (source !== null && match.kind === "matched") {
    for (const [index, row] of match.matches.entries()) {
      const key = copyKey(512, source, 266151, index + 1);

      if (row.copy.key !== key) throw new Error(`Seed ${seed}: wrong copy key ${row.copy.key}`);
      const result: (typeof expected)[number] = { key, offers: [], passes: [], winner: "", state: "exhausted" };
      const passes = new Set<string>();
      const failures = new Set<string>();
      const holders = new Set<string>();

      for (;;) {
        const member = expectedOffer(members, { roster, lootable, possession, passes, taken: takers });
        const actual = nextLegendaryCandidate(members, { roster, lootable, possession }, { holders, otherWinners: takers, passes, failures });

        if (actual?.memberId !== member?.memberId) throw new Error(`Seed ${seed}: TypeScript offer disagrees with the oracle`);

        if (member === undefined) break;

        result.offers.push(member.memberId);

        if (declined.has(member.memberId)) {
          passes.add(member.memberId);
          result.passes.push(member.memberId);
        } else {
          takers.add(member.memberId);
          result.winner = member.memberId;
          result.state = "awarded";
          break;
        }
      }

      expected.push(result);
    }
  }

  return row({
    seed: String(seed),
    source: source === null ? "nil" : quoted(source),
    slots: list(slots.map(String)),
    held: String(held),
    expected: list(expected.map(result => row({
      key: quoted(result.key), offers: list(result.offers.map(quoted)), passes: list(result.passes.map(quoted)),
      winner: quoted(result.winner), state: quoted(result.state),
    }))),
    declined: list([...declined].map(quoted)),
    possession: list([...possession].map(quoted)),
    roster: list([...roster].map(([name, online]) => row({ name: quoted(name), online: String(online === "online") }))),
    lootable: list([...lootable].map(quoted)),
    members: list(members.map(member => row({
      member_id: quoted(member.memberId), main: quoted(member.main), position: String(member.position), tier: quoted(member.tier),
      interested: String(member.interested), eligible: String(member.eligible), holder: String(member.holder), unresolved: String(member.unresolved),
    }))),
  });
}

process.stdout.write(`return ${list(seeds.map(vector))}\n`);
