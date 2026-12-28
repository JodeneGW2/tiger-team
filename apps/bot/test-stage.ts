export function requireTestStage(stage: string): string {
  const allowed = /^(?:pr-[1-9][0-9]*|req-[1-9][0-9]*|ci-main|e2e-[a-z0-9]+(?:-[a-z0-9]+)*)$/u;

  if (stage.length > 32 || !allowed.test(stage)) {
    throw new Error("Test stage refused. Use pr-<number>, req-<number>, ci-main, or e2e-<lowercase-id> (at most 32 characters). Production and name aliases are not allowed.");
  }

  return stage;
}
