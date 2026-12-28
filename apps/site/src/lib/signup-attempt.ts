type SignupResponsePolicy = { refused: boolean; clearSession: boolean };

export function signupResponsePolicy(response: Response): SignupResponsePolicy {
  return {
    refused: response.status >= 400 && response.status < 500 && response.status !== 408,
    clearSession: [401, 403].includes(response.status),
  };
}

export function signupAttempts() {
  let pending: { eventId: string; optionId: string | null; key: string } | null = null;

  return {
    clear(): void { pending = null; },
    async run<Result>(eventId: string, optionId: string | null, send: (key: string, refused: () => void) => Promise<Result>): Promise<Result> {
      if (pending?.eventId !== eventId || pending.optionId !== optionId) {
        pending = { eventId, optionId, key: crypto.randomUUID() };
      }

      const attempt = pending;
      const clear = (): void => { if (pending === attempt) pending = null; };

      const result = await send(attempt.key, clear);

      clear();

      return result;
    },
  };
}
