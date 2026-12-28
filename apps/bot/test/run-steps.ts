export function timeLeft(deadline: number, name: string): number {
  const left = deadline - Date.now();

  if (left <= 0) throw new Error(`Not run: the run used its time budget before "${name}"`);

  return left;
}

export async function runStep(passed: Set<string>, deadline: number, name: string, needs: readonly string[], body: () => Promise<void>): Promise<void> {
  const missing = needs.filter((need) => !passed.has(need));

  if (missing.length > 0) throw new Error(`Not run: the step "${missing.join('", "')}" did not pass`);
  const left = timeLeft(deadline, name);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const overrun = () => new Error(`The run used its time budget during "${name}"`);

  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(overrun()), left);
  });

  try {
    await Promise.race([body(), late]);
  } finally {
    clearTimeout(timer);
  }

  if (Date.now() >= deadline) throw overrun();
  passed.add(name);
}
