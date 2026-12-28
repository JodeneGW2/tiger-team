import { foldName, validName } from "@tiger/core/name-fold";
import * as Effect from "effect/Effect";
import type { D1Failed } from "./stores/d1.ts";
import { RosterNameStore, type NicknameEvidence } from "./stores/roster-name-store.ts";

const MAX_NICKNAME_LENGTH = 32;

export function loadNicknameEvidence(now: string): Effect.Effect<NicknameEvidence, D1Failed, RosterNameStore> {
  return Effect.flatMap(RosterNameStore, store => store.loadNicknameEvidence(now));
}

function gameName(text: string): string | null {
  const parts = text.split(" ");

  return text.length <= MAX_NICKNAME_LENGTH && parts.length === 2 && parts.every(part => validName(part) && /^\p{Lu}\p{Ll}/u.test(part)) ? text : null;
}

export function verifiedMainName(memberId: string, evidence: NicknameEvidence): string | null {
  const mains = evidence.characters.filter(character => character.memberId === memberId && character.isMain === 1);
  const [main] = mains;

  if (main === undefined || mains.length !== 1) return null;
  const first = foldName(main.first);
  const key = foldName(`${main.first} ${main.last}`);

  if (evidence.characters.some(other => other !== main && foldName(`${other.first} ${other.last}`) === key)) return null;
  const reports = evidence.seen.filter(row => row.key === key);
  const own = reports.find(row => row.memberId === memberId);

  if (reports.some(row => row.memberId !== memberId) || (own?.className != null && own.className !== main.className)) return null;
  const scanned = evidence.roster?.names.get(key);

  if (!scanned) {
    if (!own || evidence.seen.some(row => row.memberId === memberId && row.key !== key && row.key.startsWith(`${first} `))) return null;

    if (evidence.roster) {
      const names = evidence.roster.names;

      if (!names.get(first) || [...names.keys()].some(name => name.startsWith(`${first} `))) return null;

      if (evidence.characters.some(other => other !== main && foldName(other.first) === first)) return null;

      if (evidence.seen.some(row => row.key !== key && row.key.startsWith(`${first} `))) return null;
    }
  }

  if (scanned && own && scanned !== own.name) return null;

  const name = gameName(scanned ?? own?.name ?? "");

  return name === `${main.first} ${main.last}` ? name : null;
}

export function stillVerified(
  memberId: string,
  target: string,
  proof: NicknameEvidence,
  now: string,
): Effect.Effect<boolean, D1Failed, RosterNameStore> {
  const first = foldName(target).split(" ")[0] ?? "";

  return Effect.map(
    Effect.flatMap(RosterNameStore, store => store.readNicknameCheck(memberId, first, now)),
    ({ characters, reports, scanEventId }) => {
      if (scanEventId !== proof.roster?.eventId) return false;

      return verifiedMainName(memberId, { characters, seen: reports, roster: proof.roster }) === target;
    },
  );
}
