export function replyLine(line: string) {
  const text = line.trim();

  if (!text) return null;

  const kindOf = () => {
    if (/^#{1,4} /u.test(text)) return "h3";

    if (/^[-*] /u.test(text)) return "ul";

    return /^\d+[.)] /u.test(text) ? "ol" : "p";
  };

  const kind = kindOf();

  const parts = text.replace(/^(?:#{1,4}|[-*]|\d+[.)]) /u, "").split(/\*\*([^*]+)\*\*/u)
    .map((value, index) => ({ text: value, bold: index % 2 === 1 }));

  return { kind, parts };
}
