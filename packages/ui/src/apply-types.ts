export interface ApplyChrome {
  readonly title: string;
  readonly name: string;
  readonly back: string;
}

export interface ApplyLink {
  readonly url: string;
  readonly label: string;
}

export interface ApplyHiddenField {
  readonly name: string;
  readonly value: string;
}

export interface ApplySubmitAction extends ApplyLink {
  readonly submit?: ApplyHiddenField;
}

export interface ApplyHint {
  readonly text: string;
  readonly key: string;
}

export interface ApplyNavigation {
  readonly label: string;
  readonly previousLabel: string;
  readonly nextLabel: string;
  readonly previousUrl?: string;
}

export interface ApplyTextField {
  readonly kind: "text";
  readonly name: string;
  readonly maxWords: number;
  readonly characterCap: number;
  readonly placeholder: string;
  readonly lineBreakHint: ApplyHint;
  readonly rows?: number;
}

export interface ApplyLineField {
  readonly kind: "line";
  readonly name: string;
  readonly inputType: "text" | "number";
  readonly characterCap: number;
  readonly placeholder: string;
  readonly range?: { readonly min: number; readonly max: number };
}

export interface ApplyOptionsField {
  readonly kind: "options";
  readonly name: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly compact?: boolean;
  readonly other?: { readonly value: string; readonly name: string; readonly label: string; readonly characterCap: number };
}

export type ApplyFeedback =
  | { readonly kind: "error"; readonly message: string; readonly action?: ApplySubmitAction }
  | { readonly kind: "notice"; readonly message: string }
  | { readonly kind: "stop"; readonly message: string; readonly action?: ApplySubmitAction };

export interface ApplyRecovery {
  readonly key: string;
  readonly revision?: string;
  readonly answers: Readonly<Record<string, string>>;
  readonly enabled?: boolean;
}

export interface ApplyExpiry {
  readonly warning: string;
  readonly delayMs?: number;
  readonly save: ApplyLink;
}

export interface ApplyScreenInput {
  readonly chrome: ApplyChrome;
  readonly screen: number;
  readonly total: number;
  readonly progressLabel: string;
  readonly question: string;
  readonly questionKey?: string;
  readonly help: string;
  readonly intro?: { readonly title: string; readonly body: string; readonly links: readonly ApplyLink[] };
  readonly field: ApplyTextField | ApplyLineField | ApplyOptionsField;
  readonly answer: string;
  readonly action: ApplySubmitAction;
  readonly hiddenFields?: readonly ApplyHiddenField[];
  readonly navigation: ApplyNavigation;
  readonly enterHint: ApplyHint;
  readonly expiry?: ApplyExpiry;
  readonly recovery?: ApplyRecovery;
  readonly enhancement?: {
    readonly recoveryLabel: string;
  };
  readonly feedback?: ApplyFeedback;
}

export interface ApplyReviewAnswer {
  readonly question: string;
  readonly answer: string;
}

export interface ApplyReviewAction extends ApplySubmitAction {
  readonly chrome: ApplyChrome;
  readonly question: string;
  readonly help: string;
  readonly progressLabel: string;
  readonly consentLabel: string;
  readonly lootPolicyAgreementLabel: string;
  readonly lootPolicyLinks: readonly ApplyLink[];
  readonly addonExplanation: string;
  readonly addonAgreementLabel: string;
  readonly navigation: ApplyNavigation;
  readonly hiddenFields?: readonly ApplyHiddenField[];
  readonly recovery?: ApplyRecovery;
  readonly confirmed?: boolean;
  readonly error?: string;
  readonly notice?: string;
  readonly expiry?: ApplyExpiry;
}

export interface ApplySentStep {
  readonly title: string;
  readonly body: string;
}

interface ApplySentCopy {
  readonly chrome: ApplyChrome;
  readonly body: string;
  readonly status: string;
  readonly steps: readonly [ApplySentStep, ApplySentStep, ApplySentStep];
  readonly statusLink?: { readonly text: string; readonly url: string };
}

export type ApplySentState = ApplySentCopy & (
  | { readonly kind: "pending"; readonly message: string }
  | { readonly kind: "thread"; readonly link: ApplyLink }
  | { readonly kind: "join"; readonly message: string; readonly link: ApplyLink }
  | { readonly kind: "outcome"; readonly message: string; readonly link?: ApplyLink }
);
