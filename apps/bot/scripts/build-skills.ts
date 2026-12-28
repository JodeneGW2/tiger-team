import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

const OUTPUT = fileURLToPath(new URL("../src/agent-skills-data.ts", import.meta.url));

export const REFERENCES_DIR = fileURLToPath(new URL("../skills/references/", import.meta.url));

const REFERENCES_OUTPUT = fileURLToPath(new URL("../src/agent-skill-references-data.ts", import.meta.url));

export const SYSTEM_SKILLS_DIR = fileURLToPath(new URL("../skills/system/", import.meta.url));

const SYSTEM_OUTPUT = fileURLToPath(new URL("../src/system-skills-data.ts", import.meta.url));

export const EVIDENCE_FILE = fileURLToPath(new URL("../skills/shared/evidence.md", import.meta.url));

export interface EvidenceRule {
  readonly id: string;
  readonly tools: readonly string[];
  readonly text: string;
}

const list = (value: string): string[] => value.split(",").map(name => name.trim()).filter(name => name !== "");

export function parseEvidence(text: string): ReadonlyMap<string, EvidenceRule> {
  const rules = new Map<string, EvidenceRule>();

  for (const part of text.split(/^## /mu).slice(1)) {
    const [id = "", ...rest] = part.split("\n");
    const lines = rest.join("\n").trim().split("\n");
    const tools = lines[0]?.startsWith("tools:") ? list(lines.shift()?.slice("tools:".length) ?? "") : [];

    if (!/^[a-z][a-z0-9-]*$/u.test(id.trim())) throw new Error(`The evidence file has a bad rule id: ${id}`);

    if (rules.has(id.trim())) throw new Error(`The evidence file repeats the rule ${id.trim()}.`);
    rules.set(id.trim(), { id: id.trim(), tools, text: lines.join("\n").trim() });
  }

  return rules;
}

export function skillTools(text: string): string[] {
  const header = /^---\n([\s\S]*?)\n---\n/u.exec(text)?.[1] ?? "";

  return header.split("\n").flatMap(line => {
    const match = /^(tools|uses):\s*(.*)$/u.exec(line);

    return match === null ? [] : list(match[2] ?? "");
  });
}

const MARKER = /^\{\{evidence: ([a-z0-9, -]+)\}\}$/gmu;

export function expandEvidence(file: string, text: string, tools: readonly string[], rules: ReadonlyMap<string, EvidenceRule>): string {
  const expanded = text.replace(MARKER, (_line, ids: string) => list(ids).map(id => {
    const rule = rules.get(id);

    if (rule === undefined) throw new Error(`${file} asks for the unknown evidence rule ${id}.`);

    if (rule.tools.length > 0 && !rule.tools.some(tool => tools.includes(tool))) throw new Error(`${file} asks for the evidence rule ${id}, which is about ${rule.tools.join(", ")}, and the file has none of those tools.`);

    return rule.text;
  }).join("\n"));

  if (expanded.includes("{{")) throw new Error(`${file} has a {{ marker that is not an evidence line.`);

  return expanded;
}

const evidence = (): ReadonlyMap<string, EvidenceRule> => parseEvidence(readFileSync(EVIDENCE_FILE, "utf8"));

const header = (source: string, exportName: string, entries: readonly string[]): string =>
  entries.length === 0
    ? `export const ${exportName} = {} as const satisfies Readonly<Record<string, string>>;\n`
    : `export const ${exportName} = {\n${entries.join("\n")}\n} as const satisfies Readonly<Record<string, string>>;\n`;

export function renderSkillData(directory: string = SKILLS_DIR, source = "apps/bot/skills/*.md", exportName = "SKILL_FILES"): string {
  const files = readdirSync(directory).filter(name => name.endsWith(".md")).sort();
  const rules = evidence();

  return header(source, exportName, files.map(name => {
    const text = readFileSync(`${directory}${name}`, "utf8");

    return `  ${JSON.stringify(name)}: ${JSON.stringify(expandEvidence(name, text, skillTools(text), rules))},`;
  }));
}

export const renderSystemSkillData = (): string => renderSkillData(SYSTEM_SKILLS_DIR, "apps/bot/skills/system/*.md", "SYSTEM_SKILL_FILES");

export function referenceFiles(directory: string = REFERENCES_DIR): string[] {
  if (!existsSync(directory)) return [];

  return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(folder =>
    readdirSync(`${directory}${folder.name}`).filter(name => name.endsWith(".md")).map(name => `${folder.name}/${name}`)).sort();
}

export function renderReferenceData(directory: string = REFERENCES_DIR, skillsDirectory: string = SKILLS_DIR): string {
  const rules = evidence();

  return header("apps/bot/skills/references/<skill>/<topic>.md", "SKILL_REFERENCE_FILES", referenceFiles(directory).map(file => {
    const text = readFileSync(`${directory}${file}`, "utf8");
    const parent = `${skillsDirectory}${file.split("/")[0]}.md`;

    if (!existsSync(parent)) throw new Error(`The reference ${file} has no skill ${file.split("/")[0]}.`);

    return `  ${JSON.stringify(file)}: ${JSON.stringify(expandEvidence(file, text, skillTools(readFileSync(parent, "utf8")), rules))},`;
  }));
}

if (import.meta.main) {
  writeFileSync(OUTPUT, renderSkillData());
  writeFileSync(REFERENCES_OUTPUT, renderReferenceData());
  writeFileSync(SYSTEM_OUTPUT, renderSystemSkillData());
}
