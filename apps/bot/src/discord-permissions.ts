const administrator = 1n << 3n;

const bits = { view: 1n << 10n, send: 1n << 11n, embeds: 1n << 14n, attachments: 1n << 15n } as const;

export function channelPermissions(guildId: string, roles: readonly { readonly id: string; readonly permissions: string }[], channel: { readonly permission_overwrites: readonly { readonly id: string; readonly type: 0 | 1; readonly allow: string; readonly deny: string }[] }, held: readonly string[], memberId?: string): bigint {
  const ids = new Set([guildId, ...held]);
  let permissions = 0n;

  for (const role of roles) {
    if (ids.has(role.id)) permissions |= BigInt(role.permissions);
  }

  if ((permissions & administrator) !== 0n) return ~0n;
  const everyone = channel.permission_overwrites.find(entry => entry.type === 0 && entry.id === guildId);

  if (everyone !== undefined) permissions = (permissions & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let deny = 0n;
  let allow = 0n;

  for (const entry of channel.permission_overwrites) {
    if (entry.type === 0 && entry.id !== guildId && ids.has(entry.id)) {
      deny |= BigInt(entry.deny);
      allow |= BigInt(entry.allow);
    }
  }

  permissions = (permissions & ~deny) | allow;
  const member = channel.permission_overwrites.find(entry => entry.type === 1 && entry.id === memberId);

  if (member !== undefined) permissions = (permissions & ~BigInt(member.deny)) | BigInt(member.allow);

  if ((permissions & bits.view) === 0n) return 0n;

  if ((permissions & bits.send) === 0n) permissions &= ~(bits.embeds | bits.attachments);

  return permissions;
}

