import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyCommandPolicy, FENCE_TAMPER_REASON, HOOK_BYPASS_REASON } from "../../../scripts/vcs-command-policy.js";

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/u, "");

const baseline = "tools/oxlint/tiger/baseline.json";

const bypasses = [
  "git commit --no-verify -m wip",
  "git commit --no-verif -m wip",
  "git push --no-verify",
  "git push origin main --no-verify",
  "git merge --no-verify feature",
  "cd sub && git commit -m wip --no-verify",
  "/usr/bin/git commit --no-verify",
  "git commit -n -m wip",
  "git commit -nm wip",
  "git commit -anm wip",
  "git commit -m wip -n",
  "git -C . commit -n",
  "git -c core.hooksPath=/dev/null commit -m wip",
  "git -c core.hookspath=/dev/null push",
  "git config core.hooksPath .nohooks",
  "git config set core.hooksPath .nohooks",
  "LEFTHOOK=0 git commit -m wip",
  "LEFTHOOK=false git commit -m wip",
  "env LEFTHOOK=0 git commit -m wip",
  "export LEFTHOOK=0",
  "HUSKY=0 git commit -m wip",
  "HUSKY=0 jj git push",
  "LEFTHOOK_EXCLUDE=check git commit -m wip",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push",
  'bash -c "git commit --no-verify"',
  "sh -c 'git commit -n -m wip'",
  "nix develop -c git commit -n -m wip",
  "nix develop -c bash -lc 'git push --no-verify'",
  "timeout 60 git push --no-verify",
  "eval 'git commit -n'",
  "if git commit -n -m wip; then echo ok; fi",
  "git commit \\\n  --no-verify",
  "bash <<'EOF'\ngit commit -n -m wip\nEOF",
  "cat > notes.md <<EOF\ntext\nEOF\ngit push --no-verify",
  'echo "$(git commit --no-verify -m wip)"',
  'echo "`git push --no-verify`"',
  'result="$(git commit -n -m wip)"',
  'echo "outer $(echo "$(git commit -n)")"',
  "git config core.hooksPath unset",
  "git config core.hooksPath list",
  "git config core.hooksPath get",
  "git config --show-origin core.hooksPath /dev/null",
  "git config --unset core.hooksPath",
  "git config --global --unset-all core.hooksPath",
  "git config unset core.hooksPath",
  "git --config-env core.hooksPath=HOOKS commit -m wip",
  "git --config-env=core.hooksPath=HOOKS commit -m wip",
  "git -c alias.c='commit --no-verify' c -m wip",
  "git -c alias.c='commit -n' c -m wip",
  "git -c alias.c=commit c -n -m wip",
  "git -c alias.p='push --no-verify' p",
  "git -c alias.c='!git commit -n' c",
  "git -c alias.c='!git commit' c -n",
  "git -c alias.commit=log commit -n -m wip",
  "git -c alias.a=b -c alias.b=commit a -n -m wip",
  'env "LEFTHOOK=0" git commit -m wip',
  'export "LEFTHOOK=0"',
  "declare -x LEFTHOOK=0",
  "sudo 'HUSKY=0' git commit -m wip",
  "time LEFTHOOK=0 git commit -m wip",
  'env -S "git commit --no-verify -m wip"',
  'env -iS "git commit -n -m wip"',
  'env --split-string="git commit -n -m wip"',
  "env -u FOO git commit -n -m wip",
  "sudo -u builder git commit -n -m wip",
  "timeout -s KILL 60 git commit -n -m wip",
  "nice -n 5 git commit -n -m wip",
  "xargs -n 1 git push --no-verify",
  "stdbuf -oL git push --no-verify",
  "direnv exec . git commit -n -m wip",
  "mise exec -- git commit -n -m wip",
];

const tampering = [
  `echo '{}' > ${baseline}`,
  `echo '{}' >${baseline}`,
  `cat other.json >> ${baseline}`,
  `jq . x.json 2> ${baseline}`,
  `sed -i 's/1/9/' ${baseline}`,
  `perl -pi -e 's/1/9/' ${baseline}`,
  `rm ${baseline}`,
  `rm -rf tools/oxlint`,
  `rm tools/oxlint/tiger/*.json`,
  `mv ${baseline} /tmp/baseline.json`,
  `mv /tmp/baseline.json ${baseline}`,
  `cp /tmp/x.json ${baseline}`,
  `cp /tmp/baseline.json tools/oxlint/tiger/`,
  `cp /tmp/x.json ${baseline} 2>/dev/null`,
  `git rm ${baseline}`,
  `jq '.rules = {}' ${baseline} | tee ${baseline}`,
  `truncate -s 0 ${baseline}`,
  `dd if=/dev/null of=${baseline}`,
  `cd tools/oxlint/tiger && echo '{}' > baseline.json`,
  `echo '{}' > ${root}/${baseline}`,
  `python3 -c "open('${baseline}', 'w').write('{}')"`,
  `node -e "require('node:fs').writeFileSync('${baseline}', '{}')"`,
  `python3 - <<'EOF'\nopen('${baseline}', 'w').write('{}')\nEOF`,
  "npm run lint -- --record",
  "node tools/oxlint/tiger/ratchet.ts --record",
  "echo '{}' > .claude/settings.json",
  "rm .codex/hooks.json",
  "rm -rf .pi/extensions",
  "sed -i s/block/allow/ scripts/vcs-command-policy.js",
  "rm .opencode/plugins/vcs-command-policy.ts",
  "rm -rf .git/hooks",
  "echo exit 0 > .git/hooks/pre-commit",
  "chmod -x .git/hooks/pre-push",
  `echo "$(rm ${baseline})"`,
  `echo "\`rm ${baseline}\`"`,
  "git -C tools/oxlint/tiger rm baseline.json",
  "git -Ctools/oxlint/tiger rm baseline.json",
  "git -C tools/oxlint/tiger mv baseline.json /tmp/x.json",
  "cd -P tools/oxlint/tiger && echo '{}' > baseline.json",
  "cd -L tools/oxlint/tiger && echo '{}' > baseline.json",
  "cd -- tools/oxlint/tiger && echo '{}' > baseline.json",
  "pushd tools/oxlint/tiger && echo '{}' > baseline.json",
  "(cd tools/oxlint/tiger && echo '{}' > baseline.json)",
  "cp -t tools/oxlint/tiger /tmp/baseline.json",
  "cp --target-directory=tools/oxlint/tiger /tmp/baseline.json",
  "install -t .git/hooks pre-commit",
  `mv -t /tmp ${baseline}`,
  `cp /tmp/x.json ${baseline} -S .bak`,
  `install /tmp/x.json ${baseline} -m 600`,
  `sort -o${baseline} /tmp/x.json`,
  `sort --output=${baseline} /tmp/x.json`,
  `sort -uo ${baseline} /tmp/x.json`,
  `node -e "require('node:fs').rmSync('.git/hooks/pre-commit')"`,
  `node --eval="require('node:fs').writeFileSync('${baseline}', '{}')"`,
  `node -pe "require('node:fs').rmSync('.git/hooks', { recursive: true })"`,
  `python3 -c "import shutil; shutil.rmtree('.git/hooks')"`,
  `python3 -c"open('${baseline}', 'w')"`,
  `cd tools/oxlint/tiger && node -e "require('node:fs').rmSync('baseline.json')"`,
  `cd tools/oxlint/tiger && python3 -c "open('baseline.json', 'w')"`,
  "rm -rf .git/h*",
  "rm -rf .git",
  "rm -rf tools/oxl*",
  "find tools/oxlint -name baseline.json -delete",
  "find .git/hooks -type f -delete",
  "find . -name '*.json' -delete",
  "find tools/oxlint -exec rm {} +",
  "find tools/oxlint -name '*.json' | xargs rm",
  `echo ${baseline} | xargs rm -f`,
  "ls .git/hooks/* | xargs rm",
  `env -i rm ${baseline}`,
  "echo 'export default {}' > oxlint.config.ts",
  "sed -i 's/error/off/' oxlint.config.ts",
  "rm oxlint.config.ts",
  "mv oxlint.config.ts /tmp/oxlint.config.ts",
  "cp /tmp/oxlint.config.ts oxlint.config.ts",
  "node -e \"require('node:fs').writeFileSync('oxlint.config.ts', '')\"",
  "node -e \"require('node:fs').writeFileSync('./tsconfig.json', '{}')\"",
  "cd apps/site && node -e \"require('node:fs').writeFileSync('../../tsconfig.json', '{}')\"",
  "echo '{}' > tsconfig.json",
  "sed -i 's/strict/loose/' tsconfig.json",
  "rm tsconfig.json",
  "cp /tmp/tsconfig.json tsconfig.json",
  "jq '.compilerOptions.strict = false' tsconfig.json | tee tsconfig.json",
  "python3 -c \"open('tsconfig.json', 'w').write('{}')\"",
  `python3 -m json.tool /tmp/x.json ${baseline}`,
  "python -m json.tool --indent 2 /tmp/x.json tsconfig.json",
  "python3 -mjson.tool /tmp/x.json oxlint.config.ts",
  `python3 -m timeit "open('${baseline}', 'w').write('{}')"`,
  "python -u -m timeit -s \"open('oxlint.config.ts', 'w').write('')\" \"1\"",
  "python3 -m pdb -c \"open('tsconfig.json', 'w').write('{}')\" /dev/null",
  "python3 -m zipfile -e /tmp/archive.zip .",
  "python -m tarfile -e /tmp/archive.tar tools/oxlint/tiger",
];

const clean = [
  "git status",
  "git commit -m wip",
  "git commit -am wip",
  "git commit -uno -m wip",
  "git commit -m 'add -n flag docs'",
  "git commit -m '--no-verify is banned'",
  "git commit -F msg.txt -- -n",
  "git commit --author -n -m wip",
  "git commit -m wip # never add --no-verify",
  "git commit -F - <<'EOF'\nfix: refuse --no-verify\n\nLEFTHOOK=0 is refused.\nEOF",
  "git log -n 5 --grep --no-verify",
  "git push -n origin main",
  "git add -n .",
  "git config --get core.hooksPath",
  "LEFTHOOK=1 git commit -m wip",
  "jj status",
  "jj describe -m 'refuse --no-verify and LEFTHOOK=0'",
  `jj describe -m "$(cat <<'EOF'\nfix: protect ${baseline}\nEOF\n)"`,
  "jj git push --bookmark chore/fence-agent-hooks",
  `jj diff ${baseline}`,
  `jj restore --from main@origin ${baseline}`,
  `git add ${baseline}`,
  `cat ${baseline}`,
  `jq '.rules | keys' ${baseline} > /tmp/rules.json`,
  `grep -c tiger ${baseline}`,
  `cp ${baseline} /tmp/baseline.json`,
  `sed -n 1,20p ${baseline}`,
  "grep -rn 'no-verify' docs",
  "ls .git/hooks",
  "npm run lint -- --update",
  "npm run lint -- --deny-warnings scripts/vcs-command-policy.js",
  "node --test packages/core/test/vcs-command-policy.test.ts",
  "node tools/coherence/related.mjs scripts/vcs-command-policy.js",
  "echo '{}' > ~/.claude/settings.json",
  "rm -rf node_modules dist",
  "npm run test:affected",
  "grep LEFTHOOK=0 docs/notes.md",
  "rg LEFTHOOK=0",
  "git grep LEFTHOOK=0",
  "git log -S LEFTHOOK=0",
  "echo LEFTHOOK=0",
  "printf '%s' HUSKY=0",
  `time grep rm ${baseline}`,
  "nix develop -c rg git commit -n",
  `nix develop -c echo rm ${baseline}`,
  "env FOO=1 echo git commit -n",
  `sudo grep -n rm ${baseline}`,
  "timeout 60 grep -r 'git push --no-verify' docs",
  "(cd tools/oxlint/tiger && cat baseline.json); echo '{}' > baseline.json",
  "pushd tools/oxlint/tiger && cat baseline.json && popd && echo '{}' > baseline.json",
  'echo "$(git status)"',
  'git commit -m "\\$(git commit -n)"',
  'echo "\\`git push --no-verify\\`"',
  "echo '$(git commit -n)'",
  "git config core.hooksPath",
  "git config get core.hooksPath",
  "git config --global --get core.hooksPath",
  "git config --show-origin --get core.hooksPath",
  "git -c alias.st=status st",
  "git -C tools/oxlint/tiger log baseline.json",
  `grep -n '>' ${baseline}`,
  `sort -o /tmp/sorted.json ${baseline}`,
  `cp -t /tmp ${baseline}`,
  "find . -name '*.log' -delete",
  "find dist -type f -delete",
  `find tools/oxlint/tiger -name baseline.json`,
  "find . -name '*.log' | xargs rm",
  "echo /tmp/x | xargs rm",
  `node -e "console.log('ok')"`,
  `node -e "console.log(require('./apps/site/tsconfig.json'))"`,
  `python3 -c "import json; print(json.load(open('apps/bot/tsconfig.json')))"`,
  `cd apps/site && node -e "console.log(require('./tsconfig.json'))"`,
  "cat oxlint.config.ts",
  "cat tsconfig.json",
  "jq . tsconfig.json",
  "npm run lint -- --deny-warnings oxlint.config.ts",
  "echo '{}' > apps/site/tsconfig.json",
  "python3 -m unittest discover -s .github/scripts -p test_ci_scope.py",
  "python -m pytest tests/",
  "python3 -m json.tool tsconfig.json",
  `python -m json.tool --indent 2 ${baseline}`,
  "python3 -m zipfile -l /tmp/archive.zip",
  "python3 -m zipfile -e /tmp/archive.zip /tmp/out",
];

const verdicts = (commands: readonly string[]) =>
  commands.map((command) => {
    const result = applyCommandPolicy(command);

    return [command, result.action === "block" ? result.reason : "allow"];
  });

const all = (commands: readonly string[], verdict: string) => commands.map((command) => [command, verdict]);

test("every way to skip or disable a hook is refused", () => {
  assert.deepEqual(verdicts(bypasses), all(bypasses, HOOK_BYPASS_REASON));
});

test("every shell change to a verification gate is refused", () => {
  assert.deepEqual(verdicts(tampering), all(tampering, FENCE_TAMPER_REASON));
});

test("ordinary jj and git work and reads of a gate file are allowed", () => {
  assert.deepEqual(verdicts(clean), all(clean, "allow"));
});

test("a shell that already stands in the gate directory is still refused", () => {
  assert.equal(applyCommandPolicy("echo '{}' > baseline.json", `${root}/tools/oxlint/tiger`).action, "block");
  assert.equal(applyCommandPolicy("echo '{}' > baseline.json", `${root}/apps/bot`).action, "allow");
});

test("the words of a commit message never decide the verdict", () => {
  const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

  for (const message of ["--no-verify", "-n", "a; git push --no-verify", "it's LEFTHOOK=0", `> ${baseline}`, "line\nrm -rf .git/hooks"]) {
    assert.equal(applyCommandPolicy(`git commit -m ${quoted(message)}`).action, "allow", message);
    assert.equal(applyCommandPolicy(`git commit -n -m ${quoted(message)}`).action, "block", message);
  }
});

type ShellHandler = (event: { toolName: string; input: { command: string } }, ctx: { cwd: string }) => object | undefined;

const hookOutput = (file: string, command: string, env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: root }): string => {
  const [entry] = JSON.parse(readFileSync(`${root}/${file}`, "utf8")).hooks.PreToolUse;

  return execFileSync("sh", ["-c", entry.hooks[0].command], {
    cwd: `${root}/packages/core`,
    env,
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: `${root}/packages/core` }),
    encoding: "utf8",
  });
};

test("the Claude and Codex hook commands deny a bypass and stay silent for clean work", () => {
  for (const file of [".claude/settings.json", ".codex/hooks.json"]) {
    const { hookSpecificOutput } = JSON.parse(hookOutput(file, "git commit -n -m wip"));

    assert.deepEqual(hookSpecificOutput, { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: HOOK_BYPASS_REASON }, file);
    assert.equal(hookOutput(file, "jj status"), "", file);
  }
});

test("the Claude hook command finds the policy from a subdirectory without CLAUDE_PROJECT_DIR", () => {
  const env = { ...process.env };
  delete env["CLAUDE_PROJECT_DIR"];

  assert.match(hookOutput(".claude/settings.json", "git commit -n -m wip", env), /"permissionDecision":"deny"/u);
});

test("a payload or caller without a working directory is judged from the repository root", () => {
  for (const cwd of [null, undefined, ""]) {
    assert.equal(applyCommandPolicy("git push --no-verify", cwd).action, "block", String(cwd));
    assert.equal(applyCommandPolicy("echo '{}' > .claude/settings.json", cwd).action, "block", String(cwd));
  }

  for (const cwd of [null, "", 7]) {
    const output = execFileSync("node", [`${root}/scripts/vcs-command-policy.js`], {
      input: JSON.stringify({ tool_input: { command: "rm .codex/hooks.json" }, cwd }),
      encoding: "utf8",
    });

    assert.match(output, /"permissionDecision":"deny"/u, String(cwd));
  }
});

test("a checkout reached through a symlink still runs the policy", () => {
  const directory = mkdtempSync(`${tmpdir()}/vcs-policy-`);
  const link = `${directory}/checkout`;

  try {
    symlinkSync(root, link);

    for (const command of ["git push --no-verify", "echo '{}' > .claude/settings.json", "rm scripts/vcs-command-policy.js"]) {
      const output = execFileSync("node", [`${link}/scripts/vcs-command-policy.js`], {
        input: JSON.stringify({ tool_input: { command }, cwd: link }),
        encoding: "utf8",
      });

      assert.match(output, /"permissionDecision":"deny"/u, command);
    }
  } finally {
    try { unlinkSync(link); } catch {}

    rmdirSync(directory);
  }
});

test("round 2 wrapper chdir, find filters, git hooks inline, and builtin bypasses are blocked", () => {
  const blocked = [
    ["env -C tools/oxlint/tiger rm baseline.json", FENCE_TAMPER_REASON],
    ["env --chdir=tools/oxlint/tiger rm baseline.json", FENCE_TAMPER_REASON],
    ["env -C .git/hooks rm pre-commit", FENCE_TAMPER_REASON],
    ["sudo -D tools/oxlint/tiger rm baseline.json", FENCE_TAMPER_REASON],
    ["env -S '-C tools/oxlint/tiger rm baseline.json'", FENCE_TAMPER_REASON],
    ["find tools/oxlint -iname 'BASELINE.JSON' -delete", FENCE_TAMPER_REASON],
    ["find . -name '*.log' -o -path '*baseline.json' -delete", FENCE_TAMPER_REASON],
    ["find . -not \\( -name '*.log' \\) -delete", FENCE_TAMPER_REASON],
    ["find tools/oxlint -name baseline.json -exec cp /tmp/x.json {} \\;", FENCE_TAMPER_REASON],
    ["echo tools/oxlint/tiger/baseline.json | xargs cp /tmp/empty.json", FENCE_TAMPER_REASON],
    ["cd .git/hooks && node -e \"require('node:fs').rmSync('pre-commit')\"", FENCE_TAMPER_REASON],
    ["cd .git/hooks && python3 -c \"open('pre-push', 'w').write('')\"", FENCE_TAMPER_REASON],
    ["builtin export LEFTHOOK=0 && git commit -m wip", HOOK_BYPASS_REASON],
    ["builtin eval 'git commit -n'", HOOK_BYPASS_REASON],
    ["builtin cd tools/oxlint/tiger && echo '{}' > baseline.json", FENCE_TAMPER_REASON],
  ] as const;

  for (const [command, reason] of blocked) {
    assert.deepEqual(applyCommandPolicy(command, root), { action: "block", reason }, command);
  }
});

test("the Pi extension blocks a bypass before the shell runs", async () => {
  const { default: extension } = await import(new URL("../../../.pi/extensions/vcs-command-policy.ts", import.meta.url).href);
  const handlers = new Map<string, ShellHandler>();
  extension({ on: (name: string, handler: ShellHandler) => handlers.set(name, handler) });
  const call = (toolName: string, command: string) => handlers.get("tool_call")?.({ toolName, input: { command } }, { cwd: root });

  assert.deepEqual(call("bash", "git push --no-verify"), { block: true, reason: HOOK_BYPASS_REASON });
  assert.equal(call("bash", "jj status"), undefined);
  assert.equal(call("read", "git push --no-verify"), undefined);
});

test("the OpenCode plugin rejects a bypass before the shell runs", async () => {
  const { VcsCommandPolicyPlugin } = await import(new URL("../../../.opencode/plugins/vcs-command-policy.ts", import.meta.url).href);
  const hooks = await VcsCommandPolicyPlugin({ directory: root });
  const run = (tool: string, command: string) => hooks["tool.execute.before"]({ tool }, { args: { command } });

  await assert.rejects(run("bash", `rm ${baseline}`), { message: FENCE_TAMPER_REASON });
  await run("bash", "git status");
  await run("read", `rm ${baseline}`);
});
