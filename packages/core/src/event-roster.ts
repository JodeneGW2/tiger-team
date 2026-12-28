export interface RosterAttendee {
  readonly memberId: string;
  readonly displayName: string;
  readonly optionId: string;
  readonly status: "confirmed" | "waiting";
  readonly sequence: number;
}

interface RosterOption {
  readonly id: string;
  readonly label: string;
  readonly capacity: number | null;
}

export function eventRoster(event: { readonly unofficial?: boolean; readonly capacity?: number | null; readonly options: readonly RosterOption[]; readonly attendees: readonly RosterAttendee[] }) {
  const full = event.unofficial && event.capacity != null && event.attendees.filter(a => a.status === "confirmed").length >= event.capacity;

  return event.options.map(option => {
    const attendees = event.attendees.filter(attendee => attendee.optionId === option.id).sort((left, right) => left.sequence - right.sequence);
    const confirmed = attendees.filter(attendee => attendee.status === "confirmed");

    const capacity = event.unofficial ? null : option.capacity;

    return { ...option, capacity, confirmed, waiting: attendees.filter(attendee => attendee.status === "waiting"),
      open: full ? 0 : capacity === null ? null : Math.max(0, capacity - confirmed.length) };
  });
}

export function dungeonSignupAction(role: ReturnType<typeof eventRoster>[number], own?: Pick<RosterAttendee, "optionId" | "status">): "Join" | "Waitlist" | "Joined" | "Waiting" {
  if (own?.optionId === role.id) return own.status === "waiting" ? "Waiting" : "Joined";

  return role.open === 0 ? "Waitlist" : "Join";
}

export function dungeonSignupLabel(role: ReturnType<typeof eventRoster>[number], own?: Pick<RosterAttendee, "optionId" | "status">): string {
  const prefixes = { Join: "Join as", Waitlist: "Join waiting list as", Joined: "Joined as", Waiting: "Waiting as" };

  return `${prefixes[dungeonSignupAction(role, own)]} ${role.label}`;
}
