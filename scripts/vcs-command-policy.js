import { readFileSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

export const HOOK_BYPASS_REASON =
  "Blocked: this command skips or disables a verification hook. Remove `--no-verify`, `git commit -n`, `LEFTHOOK=0`, `HUSKY=0` or the `core.hooksPath` change, then fix the failure that the check reports.";

export const FENCE_TAMPER_REASON =
  "Blocked: this command changes a verification gate (the lint baseline, root lint/TypeScript config, a command policy hook or `.git/hooks`). Fix the code, not the gate. `npm run lint -- --update` lowers baseline counts. Read a gate file with `cat` or `jq`. Ask the owner before you change a gate.";

const canonicalPath = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return posix.resolve(path);
  }
};

const ROOT = canonicalPath(fileURLToPath(new URL("../", import.meta.url)));

const BASELINE = "tools/oxlint/tiger/baseline.json";

const GATE_FILES = [
  BASELINE,
  "oxlint.config.ts",
  "tsconfig.json",
  "scripts/vcs-command-policy.js",
  ".claude/settings.json",
  ".codex/hooks.json",
  ".pi/extensions/vcs-command-policy.ts",
  ".opencode/plugins/vcs-command-policy.ts",
];

const HOOK_FILES = [".git/hooks/commit-msg", ".git/hooks/pre-commit", ".git/hooks/pre-push"];

const PROTECTED = [...GATE_FILES, ...HOOK_FILES].map((file) => `${ROOT}/${file}`);

const SHELLS = new Set(["bash", "dash", "ksh", "sh", "zsh"]);

const WRAPPERS = new Map([
  ["builtin", {}],
  ["command", {}],
  ["direnv", { skip: 2 }],
  ["env", { short: "CSu", long: ["--chdir", "--split-string", "--unset"] }],
  ["exec", { short: "a" }],
  ["mise", { after: ["--"] }],
  ["nice", { short: "n", long: ["--adjustment"] }],
  ["nix", { after: ["-c", "--command"] }],
  ["nohup", {}],
  ["stdbuf", { short: "eio", long: ["--error", "--input", "--output"] }],
  ["sudo", { short: "CDghpRrTtUu", long: ["--chdir", "--group", "--host", "--prompt", "--user"] }],
  ["time", { short: "fo", long: ["--format", "--output"] }],
  ["timeout", { short: "ks", long: ["--kill-after", "--signal"], skip: 1 }],
  ["xargs", { short: "adEILnPs", long: ["--arg-file", "--delimiter", "--max-args", "--max-chars", "--max-procs"] }],
]);

const EXPORTERS = new Set(["declare", "export", "local", "readonly", "typeset"]);

const KEYWORDS = new Set(["!", "{", "do", "elif", "else", "if", "then", "until", "while"]);

const REMOVERS = new Set(["mv", "rm", "rmdir", "shred", "unlink"]);

const WRITERS = new Set(["chmod", "chown", "ed", "ex", "nano", "tee", "touch", "truncate", "vi", "vim"]);

const COPY_OPTIONS = { short: "St", long: ["--suffix", "--target-directory"] };

const COPIERS = new Map([
  ["cp", COPY_OPTIONS],
  ["install", { short: "gmoSt", long: ["--group", "--mode", "--owner", "--suffix", "--target-directory"] }],
  ["ln", COPY_OPTIONS],
  ["mv", COPY_OPTIONS],
  ["rsync", {}],
]);

const SORT_OPTIONS = { short: "koStT", long: ["--output"] };

const INTERPRETERS = new Set(["bun", "deno", "node", "perl", "python", "python3", "ruby"]);

const PYTHON_NAMES = new Set(["python", "python3"]);

const PYTHON_OPTIONS = { short: "WX", long: ["--check-hash-based-pycs"] };

const JSON_TOOL_OPTIONS = { long: ["--indent"] };

const ARCHIVE_EXTRACT_OPTIONS = { short: "e", long: ["--extract"] };

const INLINE_CODE = /^(?:-$|--(?:eval|print)(?:=|$)|-[A-Za-z]*[cEep])/u;

const IN_PLACE = new Map([
  ["perl", /^-[a-zA-Z]*i/u],
  ["sed", /^(?:-[a-zA-Z]*i|--in-place)/u],
]);

const FIND_EXEC = /^-(?:exec|execdir|ok|okdir)$/u;

const GIT_GLOBALS_WITH_VALUE = new Set(["--config-env", "--exec-path", "--git-dir", "--namespace", "--super-prefix", "--work-tree", "-C", "-c"]);

const GIT_SEARCHES = new Set(["grep", "help", "log"]);

const COMMIT_SHORT_WITH_VALUE = new Set(["C", "F", "c", "m", "t"]);

const COMMIT_SHORT_WITH_ATTACHED_VALUE = new Set(["S", "u"]);

const COMMIT_LONG_WITH_VALUE = new Set([
  "--author",
  "--cleanup",
  "--date",
  "--file",
  "--fixup",
  "--message",
  "--pathspec-from-file",
  "--reedit-message",
  "--reuse-message",
  "--squash",
  "--template",
  "--trailer",
]);

const CONFIG_UNSETS = new Set(["--unset", "--unset-all", "unset"]);

const ASSIGNMENT = /^[A-Za-z_]\w*=/u;

const HEREDOC = /^-?[ \t]*(["']?)\\?([A-Za-z_][\w-]*)\1/u;

const GLOB = /[*?[{]/u;

const BACKTICK_BODY = /^(?:\\[\s\S]|[^\\`])*/u;

const basename = (word) => word.slice(word.lastIndexOf("/") + 1);

const segment = (separator) => ({ separator, tokens: [], bodies: [], substitutions: [] });

const segmentsOf = (command, from = 0, closer = false) => {
  const segments = [segment(";")];
  let pending = [];
  let depth = 0;
  let index = from;
  let text = "";
  let started = false;
  let bare = true;
  let quote = null;
  const tokens = () => segments.at(-1).tokens;

  const finish = () => {
    if (started) tokens().push({ text, bare, operator: false });
    text = "";
    started = false;
    bare = true;
  };

  const operator = (symbol) => {
    finish();
    tokens().push({ text: symbol, bare: false, operator: true });
  };

  const substitution = (script, end) => {
    segments.at(-1).substitutions.push(script);
    text += command.slice(index, end + 1);
    index = end;
  };

  for (; index < command.length; index += 1) {
    const char = command.charAt(index);
    const next = command.charAt(index + 1);

    if (quote !== null) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"') {
        index += 1;

        if (next !== "\n") text += next;
      } else if (quote === '"' && char === "$" && next === "(") {
        const { end } = segmentsOf(command, index + 2, true);
        substitution(command.slice(index + 2, end), end);
      } else if (quote === '"' && char === "`") {
        const end = index + 1 + BACKTICK_BODY.exec(command.slice(index + 1))[0].length;
        substitution(command.slice(index + 1, end).replaceAll(/\\([$`\\"])/gu, "$1"), end);
      } else text += char;
    } else if (char === "'" || char === '"') {
      bare = started && bare;
      quote = char;
      started = true;
    } else if (char === "\\") {
      index += 1;

      if (next !== "\n") {
        text += next;
        started = true;
      }
    } else if (char === "#" && !started) {
      const end = command.indexOf("\n", index);
      index = end === -1 ? command.length : end - 1;
    } else if (char === ">") {
      if (/^\d+$/u.test(text)) started = false;
      operator(">");

      if (next === ">" || next === "|" || next === "&") index += 1;
    } else if (char === "<") {
      const heredoc = next === "<" && command.charAt(index + 2) !== "<" ? HEREDOC.exec(command.slice(index + 2)) : null;

      if (heredoc === null) {
        operator("<");

        while (command.charAt(index + 1) === "<") index += 1;
      } else {
        finish();
        pending.push({ delimiter: heredoc[2], target: segments.at(-1) });
        index += 1 + heredoc[0].length;
      }
    } else if (char === "\n" && pending.length > 0) {
      finish();

      for (const { delimiter, target } of pending) {
        const rest = command.slice(index + 1);
        const end = new RegExp(`^\\t*${delimiter}${closer ? "(?=\\)|$)" : "$"}`, "mu").exec(rest);
        target.bodies.push(end === null ? rest : rest.slice(0, end.index));
        index += end === null ? rest.length : end.index + end[0].length;
      }

      pending = [];
      segments.push(segment(";"));
    } else if (char === ")" && closer && depth === 0) break;
    else if (";&|()`\n".includes(char)) {
      finish();
      const chained = char === "|" && next === "|";

      if (chained || (char === "|" && next === "&")) index += 1;

      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
      segments.push(segment(chained ? ";" : char));
    } else if (/\s/u.test(char)) finish();
    else {
      text += char;
      started = true;
    }
  }

  finish();

  return { segments, end: Math.min(index, command.length) };
};

const parseOptions = (args, { short = "", long = [], inOrder = false }) => {
  const options = [];
  const operands = [];
  let index = 0;

  for (; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--") {
      index += 1;
      break;
    }

    if (arg.startsWith("--")) {
      const [name, ...value] = arg.split("=");

      if (value.length > 0) options.push([name, value.join("=")]);
      else if (long.includes(name)) options.push([name, args[(index += 1)] ?? ""]);
    } else if (arg.startsWith("-")) {
      const flag = [...arg].findIndex((char, position) => position > 0 && short.includes(char));

      if (flag !== -1) options.push([`-${arg[flag]}`, arg.slice(flag + 1) || (args[(index += 1)] ?? "")]);
    } else if (inOrder) break;
    else operands.push(arg);
  }

  return { options, operands: [...operands, ...args.slice(index)] };
};

const unwrap = ({ after, skip = 0, short, long }, words) => {
  const args = words.map((word) => word.text);

  if (after !== undefined) {
    const marker = args.findIndex((arg) => after.includes(arg));

    return marker === -1 ? null : { options: [], rest: words.slice(marker + 1) };
  }

  const { options, operands } = parseOptions(args, { short, long, inOrder: true });

  return { options, rest: words.slice(words.length - operands.length + skip) };
};

const programOf = (words, startCwd) => {
  const env = [];
  const wrappers = new Set();
  let rest = words;
  let cwd = startCwd;

  for (;;) {
    const readsQuotedSettings = wrappers.has("env") || wrappers.has("sudo");
    let start = 0;

    for (; start < rest.length; start += 1) {
      const { text, bare } = rest[start];

      if (ASSIGNMENT.test(text) && (bare || readsQuotedSettings)) env.push(text);
      else if (!KEYWORDS.has(text)) break;
    }

    rest = rest.slice(start);
    const name = basename(rest[0]?.text ?? "");
    const wrapper = WRAPPERS.get(name);
    const inner = wrapper === undefined ? null : unwrap(wrapper, rest.slice(1));

    if (inner === null) return { env, wrappers, argv: rest.map((word) => word.text), cwd };
    wrappers.add(name);

    if (name === "env" || name === "sudo") {
      const chdirFlag = name === "env" ? "-C" : "-D";

      for (const [flag, value] of inner.options) {
        if (flag === chdirFlag || flag === "--chdir") cwd = posix.resolve(cwd, value);
      }
    }

    rest = inner.rest;
    const split = inner.options.find(([flag]) => flag === "-S" || flag === "--split-string");

    if (split !== undefined) return { env, wrappers, argv: ["eval", ["env", split[1], ...rest.map((word) => word.text)].join(" ")], cwd };
  }
};

const setsHooksPath = (setting) => setting.split("=")[0].trim().toLowerCase() === "core.hookspath";

const disablesHooks = (setting) => {
  const [name, ...rest] = setting.split("=");
  const value = rest.join("=").trim().toLowerCase();

  return (
    (name === "LEFTHOOK" && (value === "0" || value === "false")) ||
    (name === "HUSKY" && value === "0") ||
    (name === "LEFTHOOK_EXCLUDE" && value !== "") ||
    (name.startsWith("GIT_CONFIG_") && value.includes("core.hookspath"))
  );
};

const withParents = (path) => (path.startsWith(`${ROOT}/`) ? [path, ...withParents(posix.dirname(path))] : []);

const touches = (path, removes) =>
  `${path}/`.includes(`/${BASELINE}/`) ||
  `${path}/`.includes("/.git/hooks/") ||
  PROTECTED.some(
    (gate) =>
      path === gate ||
      (removes && gate.startsWith(`${path}/`)) ||
      (GLOB.test(path) && (removes ? withParents(gate) : [gate]).some((target) => posix.matchesGlob(target, path))),
  );

const PATH_CHAR = /[A-Za-z0-9_.\-/]/u;

const mentionsName = (source, name) => {
  if (name === "") return false;

  if (name.includes("/")) return source.includes(name);

  let from = 0;

  while (from <= source.length - name.length) {
    const index = source.indexOf(name, from);

    if (index === -1) return false;

    const before = index === 0 ? "" : source.charAt(index - 1);

    const hasDotSlash =
      index >= 2 && source.slice(index - 2, index) === "./" && (index === 2 || !PATH_CHAR.test(source.charAt(index - 3)));

    const after = index + name.length < source.length ? source.charAt(index + name.length) : "";

    if ((before === "" || !PATH_CHAR.test(before) || hasDotSlash) && (after === "" || !PATH_CHAR.test(after))) return true;

    from = index + 1;
  }

  return false;
};

const mentionsGate = (sources, cwd) => {
  const names = [...GATE_FILES, ".git/hooks", ...HOOK_FILES].flatMap((file) => {
    const absolute = `${ROOT}/${file}`;
    const relative = posix.relative(cwd, absolute);

    return file.includes("/") ? [file, relative] : [absolute, relative];
  });

  return sources.some((source) => names.some((name) => mentionsName(source, name)));
};

const writesInline = (args, bodies, cwd) =>
  (bodies.length > 0 || args.some((arg) => INLINE_CODE.test(arg))) && mentionsGate([...args, ...bodies], cwd);

const pythonModuleInvocation = (args) => {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--" || arg === "-" || !arg.startsWith("-")) return null;

    if (arg.startsWith("--")) {
      if (PYTHON_OPTIONS.long.includes(arg)) index += 1;
      continue;
    }

    for (let pos = 1; pos < arg.length; pos += 1) {
      const char = arg.charAt(pos);

      if (char === "c") return null;

      if (char === "m") {
        const attached = arg.slice(pos + 1);

        return {
          mod: attached || (args[index + 1] ?? ""),
          rest: attached ? args.slice(index + 1) : args.slice(index + 2),
        };
      }

      if (PYTHON_OPTIONS.short.includes(char)) {
        if (pos === arg.length - 1) index += 1;
        break;
      }
    }
  }

  return null;
};

const writesPythonModule = (args, bodies, cwd, hits) => {
  const invocation = pythonModuleInvocation(args);

  if (invocation === null) return false;

  const { mod, rest } = invocation;

  if (mod === "json.tool") {
    const { operands } = parseOptions(rest, JSON_TOOL_OPTIONS);

    return hits(operands.slice(1)) || (bodies.length > 0 && mentionsGate(bodies, cwd));
  }

  if ((mod === "tarfile" || mod === "zipfile") && rest.some((arg) => arg === "-e" || arg === "--extract")) {
    const { operands } = parseOptions(rest, ARCHIVE_EXTRACT_OPTIONS);

    return hits([operands[0] ?? "."], true);
  }

  return mentionsGate([...rest, ...bodies], cwd) || hits(rest.filter((arg) => !arg.startsWith("-")));
};

const writesGate = (name, args, bodies, cwd) => {
  const hits = (paths, removes = false) => paths.some((path) => touches(posix.resolve(cwd, path), removes));
  const operands = args.filter((arg) => !arg.startsWith("-"));

  if (COPIERS.has(name)) {
    const parsed = parseOptions(args, COPIERS.get(name));
    const directory = parsed.options.find(([flag]) => flag === "-t" || flag === "--target-directory")?.[1];
    const sources = directory === undefined ? parsed.operands.slice(0, -1) : parsed.operands;
    const copies = sources.map((source) => posix.join(directory ?? parsed.operands.at(-1), basename(source)));

    if (name === "mv") return hits(parsed.operands, true) || hits(copies);

    return hits(directory === undefined ? [...parsed.operands.slice(-1), ...copies] : copies);
  }

  if (REMOVERS.has(name)) return hits(operands, true);

  if (WRITERS.has(name)) return hits(operands);

  if (name === "dd") return hits(args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3)));

  if (name === "sort") {
    const { options } = parseOptions(args, SORT_OPTIONS);

    return hits(options.filter(([flag]) => flag === "-o" || flag === "--output").map(([, value]) => value));
  }

  if (args.some((arg) => IN_PLACE.get(name)?.test(arg)) && hits(operands)) return true;

  return (
    (PYTHON_NAMES.has(name) && writesPythonModule(args, bodies, cwd, hits)) ||
    (INTERPRETERS.has(name) && writesInline(args, bodies, cwd))
  );
};

const destroys = (name, args) => REMOVERS.has(name) || WRITERS.has(name) || COPIERS.has(name) || args.some((arg) => IN_PLACE.get(name)?.test(arg));

const findDestroys = (args) =>
  args.includes("-delete") || args.some((arg, index) => FIND_EXEC.test(args[index - 1]) && destroys(basename(arg), args.slice(index + 1)));

const findsGate = (args, cwd) => {
  const tests = args.findIndex((arg) => /^[-!(]/u.test(arg) && !/^-[HLP]$/u.test(arg));
  const starts = args.slice(0, tests === -1 ? args.length : tests).filter((arg) => !arg.startsWith("-"));
  const roots = (starts.length === 0 ? ["."] : starts).map((start) => posix.resolve(cwd, start));
  const complexFilter = args.some((arg) => /^(?:-o|-or|!|-not|\()$/u.test(arg));

  const nameMatchers = complexFilter
    ? []
    : args.flatMap((arg, index) => (/^-i?name$/u.test(args[index - 1]) ? [[args[index - 1] === "-iname", arg]] : []));

  if (nameMatchers.length === 0) return roots.some((root) => touches(root, true));

  const selected = (gate) =>
    nameMatchers.some(([insensitive, pattern]) =>
      insensitive
        ? posix.matchesGlob(posix.basename(gate).toLowerCase(), pattern.toLowerCase())
        : posix.matchesGlob(posix.basename(gate), pattern),
    );

  return roots.some((root) => touches(root, false) || PROTECTED.some((gate) => gate.startsWith(`${root}/`) && selected(gate)));
};

const feedsGate = ([program, ...args], cwd, removes) =>
  basename(program) === "find"
    ? findsGate(args, cwd)
    : args.some((arg) => !arg.startsWith("-") && touches(posix.resolve(cwd, arg), removes));

const recordsBaseline = (name, args) =>
  args.includes("--record") &&
  ((name === "npm" && args.includes("lint")) || (name === "node" && args.some((arg) => arg.endsWith("ratchet.ts"))));

const isNoVerify = (arg) => arg.length >= "--no-veri".length && "--no-verify".startsWith(arg);

const commitSkipsHooks = (args) => {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--") return false;

    if (isNoVerify(arg)) return true;

    if (COMMIT_LONG_WITH_VALUE.has(arg)) index += 1;
    else if (/^-[^-]/u.test(arg)) {
      for (let flag = 1; flag < arg.length; flag += 1) {
        const char = arg.charAt(flag);

        if (char === "n") return true;

        if (COMMIT_SHORT_WITH_ATTACHED_VALUE.has(char)) break;

        if (COMMIT_SHORT_WITH_VALUE.has(char)) {
          if (flag === arg.length - 1) index += 1;
          break;
        }
      }
    }
  }

  return false;
};

const firstVerdict = (scripts, cwd) => scripts.map((script) => commandVerdict(script, cwd)).find((found) => found !== null) ?? null;

const shellQuoted = (word) => `'${word.replaceAll("'", "'\\''")}'`;

const aliasVerdict = (value, args, cwd, others) => {
  if (value.startsWith("!")) return commandVerdict([value.slice(1), ...args.map(shellQuoted)].join(" "), cwd);
  const words = segmentsOf(value).segments[0].tokens.map((token) => token.text);

  return gitVerdict([...words, ...args], cwd, others);
};

const gitVerdict = (args, start, inherited = []) => {
  const aliases = new Map(inherited);
  let cwd = start;
  let index = 0;

  while (args[index]?.startsWith("-")) {
    const option = args[index];
    const value = args[index + 1] ?? "";
    const setting = option === "-c" || option === "--config-env" ? value : /^(?:-c|--config-env=)(.*)$/su.exec(option)?.[1];

    if (option.startsWith("-C")) cwd = posix.resolve(cwd, option.slice(2) || value);

    if (setting !== undefined) {
      if (setsHooksPath(setting)) return HOOK_BYPASS_REASON;
      const alias = /^alias\.([^=]+)=(.*)$/isu.exec(setting);

      if (alias !== null) aliases.set(alias[1].toLowerCase(), alias[2]);
    }

    index += GIT_GLOBALS_WITH_VALUE.has(option) ? 2 : 1;
  }

  const [subcommand = "", ...rest] = args.slice(index);
  const invoked = subcommand.toLowerCase();
  const alias = aliases.get(invoked);
  const expandedVerdict = alias === undefined ? null : aliasVerdict(alias, rest, cwd, [...aliases].filter(([name]) => name !== invoked));

  if (expandedVerdict !== null) return expandedVerdict;

  if (subcommand === "commit") return commitSkipsHooks(rest) ? HOOK_BYPASS_REASON : null;

  if (subcommand === "config") {
    const key = rest.findIndex(setsHooksPath);
    const reads = key === rest.length - 1 && !rest[key].includes("=") && !rest.some((arg) => CONFIG_UNSETS.has(arg));

    return key === -1 || reads ? null : HOOK_BYPASS_REASON;
  }

  const options = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;

  if (!GIT_SEARCHES.has(subcommand) && options.some(isNoVerify)) return HOOK_BYPASS_REASON;

  return (subcommand === "rm" || subcommand === "mv") && writesGate(subcommand, rest, [], cwd) ? FENCE_TAMPER_REASON : null;
};

const programVerdict = ({ name, args, bodies, cwd, piped }) => {
  if (name === "git") return gitVerdict(args, cwd);

  if (name === "eval") return commandVerdict(args.join(" "), cwd);

  if (SHELLS.has(name)) {
    const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/u.test(arg));

    return firstVerdict(flag === -1 ? bodies : [args[flag + 1] ?? ""], cwd);
  }

  const tampers =
    recordsBaseline(name, args) ||
    writesGate(name, args, bodies, cwd) ||
    (name === "find" && findDestroys(args) && findsGate(args, cwd)) ||
    (destroys(name, args) && piped.some((argv) => feedsGate(argv, cwd, REMOVERS.has(name))));

  return tampers ? FENCE_TAMPER_REASON : null;
};

const commandVerdict = (command, start) => {
  let cwd = start;
  let pipeline = [];
  const subshells = [];
  const pushed = [];

  for (const { separator, tokens, bodies, substitutions } of segmentsOf(command).segments) {
    if (separator === "(") subshells.push(cwd);
    else if (separator === ")") cwd = subshells.pop() ?? cwd;
    else if (separator !== "|") pipeline = [];
    const words = tokens.filter((token, index) => !token.operator && !tokens[index - 1]?.operator);
    const redirected = tokens.filter((token, index) => !token.operator && tokens[index - 1]?.operator && tokens[index - 1].text === ">");
    const { env, wrappers, argv, cwd: commandCwd } = programOf(words, cwd);
    const [program = "", ...args] = argv;
    const name = basename(program);

    if ((EXPORTERS.has(name) ? [...env, ...args] : env).some(disablesHooks)) return HOOK_BYPASS_REASON;

    if (redirected.some((token) => touches(posix.resolve(cwd, token.text), false))) return FENCE_TAMPER_REASON;
    let reason = firstVerdict(substitutions, cwd);

    if (name === "cd" || name === "pushd") {
      if (name === "pushd") pushed.push(cwd);
      cwd = posix.resolve(cwd, args.find((arg) => !/^-./u.test(arg)) ?? ".");
    } else if (name === "popd") cwd = pushed.pop() ?? cwd;
    else reason ??= programVerdict({ name, args, bodies, cwd: commandCwd, piped: wrappers.has("xargs") ? pipeline : [] });

    if (reason !== null) return reason;

    if (argv.length > 0) pipeline.push(argv);
  }

  return null;
};

export const applyCommandPolicy = (command, cwd) => {
  const reason = commandVerdict(command, canonicalPath(posix.resolve(ROOT, cwd || ".")));

  return reason === null ? { action: "allow" } : { action: "block", reason };
};

const workingDirectory = (value) => (value === String(value) && value !== "" ? value : ROOT);

const isEntrypoint = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isEntrypoint()) {
  const payload = JSON.parse(readFileSync(0, "utf8"));
  const result = applyCommandPolicy(String(payload.tool_input?.command ?? ""), workingDirectory(payload.cwd));

  if (result.action === "block") {
    process.stdout.write(
      `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: result.reason } })}\n`,
    );
  }
}
