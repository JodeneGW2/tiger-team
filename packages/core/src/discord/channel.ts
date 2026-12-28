export function officersChannel(env: { readonly DISCORD_OFFICERS_CHANNEL_ID?: string }): string | null {
  const value = env.DISCORD_OFFICERS_CHANNEL_ID?.trim();

  return value ? value : null;
}
