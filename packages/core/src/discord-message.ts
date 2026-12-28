export interface DiscordEmbedFooter {
  readonly text: string;
  readonly icon_url?: string | undefined;
}

export interface DiscordEmbedAuthor {
  readonly name: string;
  readonly url?: string | undefined;
  readonly icon_url?: string | undefined;
}

export interface DiscordEmbedField {
  readonly name: string;
  readonly value: string;
  readonly inline?: boolean | undefined;
}

export interface DiscordEmbed {
  readonly title?: string | undefined;
  readonly type?: string | undefined;
  readonly description?: string | undefined;
  readonly url?: string | undefined;
  readonly timestamp?: string | undefined;
  readonly color?: number | undefined;
  readonly footer?: DiscordEmbedFooter | undefined;
  readonly image?: { readonly url: string } | undefined;
  readonly thumbnail?: { readonly url: string } | undefined;
  readonly video?: { readonly url?: string } | undefined;
  readonly provider?: { readonly name?: string; readonly url?: string } | undefined;
  readonly author?: DiscordEmbedAuthor | undefined;
  readonly fields?: readonly DiscordEmbedField[] | undefined;
}

export interface DiscordButtonComponent {
  readonly type: 2;
  readonly style: number;
  readonly label?: string | undefined;
  readonly custom_id?: string | undefined;
  readonly url?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly emoji?: {
    readonly id?: string | undefined;
    readonly name?: string | undefined;
    readonly animated?: boolean | undefined;
  };
}

export interface DiscordActionRow {
  readonly type: 1;
  readonly components: readonly DiscordButtonComponent[];
}

export interface DiscordAllowedMentions {
  readonly parse?: readonly string[] | undefined;
  readonly roles?: readonly string[] | undefined;
  readonly users?: readonly string[] | undefined;
  readonly replied_user?: boolean | undefined;
}

export interface DiscordMessagePayload {
  readonly content?: string | undefined;
  readonly embeds?: readonly DiscordEmbed[] | undefined;
  readonly components?: readonly DiscordActionRow[] | undefined;
  readonly flags?: number | undefined;
  readonly allowed_mentions?: DiscordAllowedMentions | undefined;
}

export interface DiscordMessageAuthor {
  readonly id: string;
  readonly bot?: boolean | undefined;
}

export interface DiscordMessage {
  readonly id: string;
  readonly channel_id?: string | undefined;
  readonly author?: DiscordMessageAuthor | undefined;
  readonly content?: string | undefined;
  readonly embeds?: readonly DiscordEmbed[] | undefined;
  readonly components?: readonly DiscordActionRow[] | undefined;
}
