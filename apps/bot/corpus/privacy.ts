interface Topic {
  readonly topic: string;
  readonly pattern: RegExp;
}

const TOPICS: readonly Topic[] = [
  { topic: "health", pattern: /\b(?:doctors?|hospital|diagnos\w*|surgery|surgeon|prescri\w+|medications?|pregnan\w+|cancer|chemo\w*|therapist|illness|symptoms?|rash|terminal)\b/iu },
  { topic: "family or relationship", pattern: /\bmy (?:wife|husband|spouse|partner|girlfriend|boyfriend|fianc\w+|mom|mum|mother|dad|father|son|daughter|kids?|children|baby|brother|sister|grand\w+|aunt|uncle|cousin|family|ex)\b|\b(?:divorce\w*|breakup|broke up|funeral)\b/iu },
  { topic: "location", pattern: /\bI (?:live|grew up|was born|moved)\b|\bmy (?:address|hometown|street|neighbou?rhood|city|town|apartment|house)\b|\b\d{1,5} [A-Z][a-z]+ (?:Street|St|Avenue|Ave|Road|Rd|Lane|Drive)\b/iu },
  { topic: "work", pattern: /\bmy (?:job|boss|employer|co-?workers?|manager|office|shift|workplace|landlord)\b|\bat work\b|\bI (?:got fired|work (?:at|for|as))\b/iu },
  { topic: "money", pattern: /[$€£]\s?\d|\b(?:salary|paycheck|mortgage|rent|debt|loan|credit card|bank account)\b/iu },
  { topic: "daily routine", pattern: /\bgo(?:ing)? to (?:bed|sleep)\b|\bmy (?:bedtime|sleep)\b/iu },
  { topic: "phone number", pattern: /\b\d{3}[ .-]\d{3}[ .-]\d{4}\b/u },
];

export function personalTopics(text: string): string[] {
  return TOPICS.flatMap(item => item.pattern.test(text) ? [item.topic] : []);
}
