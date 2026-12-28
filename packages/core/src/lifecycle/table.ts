export interface TransitionSpec<TState extends string = string> {
  readonly target?: TState | undefined;
  readonly call?: never;
}

export interface StateNode<TState extends string = string> {
  readonly on?: Readonly<Record<string, TransitionSpec<TState> | undefined>> | undefined;
}

export type StateTable<TState extends string = string> = Readonly<
  Record<TState, StateNode<TState>>
>;

const SQL_STATE_NAME = /^[a-z][a-z0-9_-]*$/u;

function ownTransition<TState extends string>(
  node: StateNode<TState> | undefined,
  eventType: string,
): TransitionSpec<TState> | undefined {
  const on = node?.on;

  if (on === undefined || !Object.hasOwn(on, eventType)) return undefined;

  const transition = on[eventType];

  if (transition instanceof Function) {
    throw new TypeError(`Lifecycle transition "${eventType}" must be a static { target } object, not a function.`);
  }

  return transition;
}

export function sourcesOf<TState extends string>(
  states: StateTable<TState>,
  eventType: string,
): readonly TState[] {
  const found: TState[] = [];

  for (const state in states) {
    if (!Object.hasOwn(states, state)) continue;

    if (ownTransition(states[state], eventType) !== undefined) {
      found.push(state);
    }
  }

  return found;
}

export function targetOf<TState extends string>(
  states: StateTable<TState>,
  eventType: string,
): TState | null {
  let resolved: TState | null = null;

  for (const source of sourcesOf(states, eventType)) {
    const transition = ownTransition(states[source], eventType);

    if (transition === undefined) return null;

    const target = transition.target ?? source;

    if (resolved === null) {
      resolved = target;
    } else if (resolved !== target) {
      return null;
    }
  }

  return resolved;
}

export function sqlStateList(names: readonly string[]): string {
  if (names.length === 0) {
    throw new RangeError("sqlStateList requires at least one state name.");
  }

  const parts: string[] = [];

  for (const name of names) {
    if (!SQL_STATE_NAME.test(name)) {
      throw new RangeError(`Invalid SQL state name: ${name}`);
    }

    parts.push(`'${name}'`);
  }

  return parts.join(", ");
}

export function targetSql<TState extends string>(states: StateTable<TState>, eventType: string, lifecycle: string): string {
  const target = targetOf(states, eventType);

  if (target === null) throw new RangeError(`${lifecycle} lifecycle event "${eventType}" has no unique target state.`);

  return sqlStateList([target]);
}

export function next<TState extends string>(
  states: StateTable<TState>,
  value: TState,
  eventType: string,
): TState | null {
  if (!Object.hasOwn(states, value)) return null;

  const transition = ownTransition(states[value], eventType);

  if (transition === undefined) return null;

  return transition.target ?? value;
}
