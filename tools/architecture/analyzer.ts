import ts from "typescript";
import {
  classifyLayer,
  classifyWorkspace,
  isProductionLayer,
  normalizeRepoPath,
  type AnalyzedModule,
  type BypassDirective,
  type ImportReference,
  type RuntimeCall,
  type SourceInput,
  type TypeEscape,
} from "./model.ts";
import * as Match from "effect/Match";

interface CommentRecord {
  readonly line: number;
  readonly endLine: number;
  readonly body: string;
}

const PLACEHOLDER_REASONS = new Set([
  "todo",
  "fixme",
  "hack",
  "temp",
  "tmp",
  "ignore",
  "ignored",
  "wip",
  "later",
  "workaround",
  "needed",
  "required",
  "fix",
  "none",
  "n/a",
  "because",
  "reason",
]);

const MIN_REASON_LENGTH = 10;

export function hasSubstantiveReason(rawReason: string): boolean {
  const normalized = rawReason
    .replace(/^[-*:\s/]+/u, "")
    .replace(/[\s*/]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim();

  if (normalized.length < MIN_REASON_LENGTH) return false;

  const lower = normalized.toLowerCase();

  if (PLACEHOLDER_REASONS.has(lower)) return false;

  const words = lower.split(/[^a-z0-9]+/u).filter(word => word.length > 0);

  if (words.length < 2) return false;

  return words.some(word => !PLACEHOLDER_REASONS.has(word));
}

interface ScriptBlock {
  readonly code: string;
  readonly start: number;
  readonly browser: boolean;
  readonly tsx?: boolean;
}

const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

const RCDATA_EXPRESSION_TAGS = new Set(["textarea", "title"]);

const NO_REGEX_AFTER = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.Identifier,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.ThisKeyword,
  ts.SyntaxKind.SuperKeyword,
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword,
  ts.SyntaxKind.NullKeyword,
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.CloseBraceToken,
  ts.SyntaxKind.PlusPlusToken,
  ts.SyntaxKind.MinusMinusToken,
  ts.SyntaxKind.LessThanToken,
]);

const JS_SCRIPT_TYPES = new Set([
  "",
  "module",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
]);

const TAG_NAME = /<([a-zA-Z][\w:.-]*)/uy;

const ATTRIBUTE_NAME = /[^\s=>/{]+/uy;

const UNQUOTED_VALUE = /[^\s>]+/uy;

function isJavaScriptScriptType(typeAttr: string | null | undefined): boolean {
  if (typeAttr === undefined || typeAttr === null) return true;

  return JS_SCRIPT_TYPES.has(typeAttr.trim().toLowerCase());
}

function wrapExpressionBlock(raw: string): string {
  const inner = raw.startsWith("{") && raw.endsWith("}") ? raw.slice(1, -1) : raw;
  const stripped = inner.replace(/^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))*/u, "");

  return stripped.startsWith("...") ? `({${inner}})` : `(${inner})`;
}

const CONTROL_FLOW_PAREN_KEYWORDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfKeyword,
  ts.SyntaxKind.WhileKeyword,
  ts.SyntaxKind.ForKeyword,
  ts.SyntaxKind.WithKeyword,
]);

const OBJECT_LITERAL_BEFORE_BRACE = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.QuestionToken,
  ts.SyntaxKind.DotDotDotToken,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.DeleteKeyword,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.NewKeyword,
  ts.SyntaxKind.OfKeyword,
  ts.SyntaxKind.AsKeyword,
  ts.SyntaxKind.SatisfiesKeyword,
  ts.SyntaxKind.DefaultKeyword,
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.TildeToken,
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
]);

type BraceKind = "astro" | "block" | "expr-block" | "object" | "template";

interface PendingHeader {
  readonly kind: "block" | "expr-block";
  readonly parenDepth: number;
  readonly bracketDepth: number;
  angleDepth: number;
}

interface BraceFrame {
  readonly kind: BraceKind;
  readonly parenBase: number;
  readonly bracketBase: number;
  ternaryDepth: number;
  inReturnType: boolean;
  returnTypeParenBase: number;
  returnTypeBracketBase: number;
  readonly pendingHeaders: PendingHeader[];
}

const RETURN_TYPE_LITERAL_BEFORE_BRACE = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ColonToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.CommaToken,
]);

function isStatementBodyKind(kind: BraceKind): boolean {
  return kind === "block" || kind === "expr-block";
}

function isExpressionPosition(
  stack: readonly BraceFrame[],
  parenDepth: number,
  bracketDepth: number,
  prevToken: ts.SyntaxKind,
  prevPrevToken: ts.SyntaxKind,
  prevColonWasTernary: boolean,
  forClassOrFn: boolean,
): boolean {
  const top = stack.at(-1);

  if (top === undefined) return false;

  if (!isStatementBodyKind(top.kind)) return true;

  if (parenDepth > top.parenBase || bracketDepth > top.bracketBase) return true;

  if (
    forClassOrFn
    && prevToken === ts.SyntaxKind.DefaultKeyword
    && prevPrevToken === ts.SyntaxKind.ExportKeyword
  ) {
    return false;
  }

  if (OBJECT_LITERAL_BEFORE_BRACE.has(prevToken)) return true;

  if (prevToken === ts.SyntaxKind.VoidKeyword && prevPrevToken !== ts.SyntaxKind.ColonToken) {
    return true;
  }

  if (prevToken === ts.SyntaxKind.ColonToken && prevColonWasTernary) return true;

  return false;
}

function classifyOpenBrace(
  stack: readonly BraceFrame[],
  parenDepth: number,
  bracketDepth: number,
  prevToken: ts.SyntaxKind,
  prevPrevToken: ts.SyntaxKind,
  prevColonWasTernary: boolean,
): BraceKind {
  const top = stack.at(-1);

  if (top === undefined) return "astro";

  const atReturnTypeBase =
    top.inReturnType
    && parenDepth === top.returnTypeParenBase
    && bracketDepth === top.returnTypeBracketBase;

  if (atReturnTypeBase && RETURN_TYPE_LITERAL_BEFORE_BRACE.has(prevToken)) {
    return "object";
  }

  const topHeader = top.pendingHeaders.at(-1);

  if (
    topHeader !== undefined
    && parenDepth === topHeader.parenDepth
    && bracketDepth === topHeader.bracketDepth
    && topHeader.angleDepth === 0
  ) {
    top.pendingHeaders.pop();

    if (atReturnTypeBase) top.inReturnType = false;

    return topHeader.kind;
  }

  if (atReturnTypeBase) {
    top.inReturnType = false;

    return "block";
  }

  if (OBJECT_LITERAL_BEFORE_BRACE.has(prevToken)) return "object";

  if (prevToken === ts.SyntaxKind.VoidKeyword && prevPrevToken !== ts.SyntaxKind.ColonToken) {
    return "object";
  }

  if (prevToken === ts.SyntaxKind.OpenBraceToken && !isStatementBodyKind(top.kind)) return "object";

  if (prevToken === ts.SyntaxKind.ColonToken && (!isStatementBodyKind(top.kind) || prevColonWasTernary)) {
    return "object";
  }

  return "block";
}

function scanBalancedJs(
  content: string,
  open: number,
  initialStack: readonly BraceKind[],
  initialPrevToken: ts.SyntaxKind,
  scanner: ts.Scanner,
): number {
  const stack: BraceFrame[] = initialStack.map(kind => ({
    kind,
    parenBase: 0,
    bracketBase: 0,
    ternaryDepth: 0,
    inReturnType: false,
    returnTypeParenBase: 0,
    returnTypeBracketBase: 0,
    pendingHeaders: [],
  }));

  const parenStack: boolean[] = [];
  let bracketDepth = 0;
  let prevToken = initialPrevToken;
  let prevPrevToken = ts.SyntaxKind.Unknown;
  let controlFlowParenPending = false;
  let prevWasFor = false;
  let prevClosedControlFlowParen = false;
  let prevClosedBlockBrace = false;
  let pendingQuestion = false;
  let prevColonWasTernary = false;
  let prevAsyncWasExprPos = false;

  while (true) {
    let token = scanner.scan();

    if (token === ts.SyntaxKind.EndOfFileToken) return content.length;

    const regexAllowedAfterPrev =
      prevToken === ts.SyntaxKind.CloseParenToken
        ? prevClosedControlFlowParen
        : prevToken === ts.SyntaxKind.CloseBraceToken
          ? prevClosedBlockBrace
          : !NO_REGEX_AFTER.has(prevToken);

    if (
      (token === ts.SyntaxKind.SlashToken || token === ts.SyntaxKind.SlashEqualsToken)
      && regexAllowedAfterPrev
    ) {
      token = scanner.reScanSlashToken();
    }

    const currentFrame = stack.at(-1);

    if (pendingQuestion) {
      if (
        token !== ts.SyntaxKind.ColonToken
        && token !== ts.SyntaxKind.CommaToken
        && token !== ts.SyntaxKind.CloseParenToken
        && token !== ts.SyntaxKind.SemicolonToken
        && currentFrame !== undefined
      ) {
        currentFrame.ternaryDepth += 1;
      }

      pendingQuestion = false;
    }

    let colonWasTernary = false;

    if (token === ts.SyntaxKind.QuestionToken) {
      pendingQuestion = true;
    } else if (token === ts.SyntaxKind.ColonToken && currentFrame !== undefined && currentFrame.ternaryDepth > 0) {
      currentFrame.ternaryDepth -= 1;
      colonWasTernary = true;
    }

    const isPropertyAccess =
      prevToken === ts.SyntaxKind.DotToken || prevToken === ts.SyntaxKind.QuestionDotToken;

    let asyncWasExprPos = false;

    if (!isPropertyAccess && token === ts.SyntaxKind.AsyncKeyword) {
      asyncWasExprPos = isExpressionPosition(
        stack,
        parenStack.length,
        bracketDepth,
        prevToken,
        prevPrevToken,
        prevColonWasTernary,
        true,
      );
    } else if (
      !isPropertyAccess
      && (token === ts.SyntaxKind.ClassKeyword || token === ts.SyntaxKind.FunctionKeyword)
      && currentFrame !== undefined
    ) {
      const isExpr =
        token === ts.SyntaxKind.FunctionKeyword && prevToken === ts.SyntaxKind.AsyncKeyword
          ? prevAsyncWasExprPos
          : isExpressionPosition(
              stack,
              parenStack.length,
              bracketDepth,
              prevToken,
              prevPrevToken,
              prevColonWasTernary,
              true,
            );

      currentFrame.pendingHeaders.push({
        kind: isExpr ? "expr-block" : "block",
        parenDepth: parenStack.length,
        bracketDepth,
        angleDepth: 0,
      });
    }

    if (
      token === ts.SyntaxKind.ColonToken
      && !colonWasTernary
      && prevToken === ts.SyntaxKind.CloseParenToken
      && currentFrame !== undefined
    ) {
      currentFrame.inReturnType = true;
      currentFrame.returnTypeParenBase = parenStack.length;
      currentFrame.returnTypeBracketBase = bracketDepth;
    }

    const activeHeader = currentFrame?.pendingHeaders.at(-1);

    if (
      activeHeader !== undefined
      && parenStack.length === activeHeader.parenDepth
      && bracketDepth === activeHeader.bracketDepth
    ) {
      if (token === ts.SyntaxKind.LessThanToken) {
        activeHeader.angleDepth += 1;
      } else if (token === ts.SyntaxKind.GreaterThanToken && activeHeader.angleDepth > 0) {
        activeHeader.angleDepth -= 1;
      } else if (token === ts.SyntaxKind.GreaterThanGreaterThanToken && activeHeader.angleDepth > 0) {
        activeHeader.angleDepth = Math.max(0, activeHeader.angleDepth - 2);
      } else if (token === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken && activeHeader.angleDepth > 0) {
        activeHeader.angleDepth = Math.max(0, activeHeader.angleDepth - 3);
      } else if (token === ts.SyntaxKind.SemicolonToken) {
        currentFrame?.pendingHeaders.pop();
      }
    }

    if (
      currentFrame !== undefined
      && currentFrame.inReturnType
      && (token === ts.SyntaxKind.SemicolonToken || token === ts.SyntaxKind.EqualsToken)
      && parenStack.length === currentFrame.returnTypeParenBase
      && bracketDepth === currentFrame.returnTypeBracketBase
    ) {
      currentFrame.inReturnType = false;
    }

    let closedControlFlowParen = false;

    if (token === ts.SyntaxKind.OpenParenToken) {
      parenStack.push(controlFlowParenPending);
      controlFlowParenPending = false;
      prevWasFor = false;
    } else if (token === ts.SyntaxKind.CloseParenToken) {
      closedControlFlowParen = parenStack.pop() ?? false;
      controlFlowParenPending = false;
      prevWasFor = false;

      if (currentFrame !== undefined && currentFrame.inReturnType && parenStack.length < currentFrame.returnTypeParenBase) {
        currentFrame.inReturnType = false;
      }
    } else if (!isPropertyAccess && CONTROL_FLOW_PAREN_KEYWORDS.has(token)) {
      controlFlowParenPending = true;
      prevWasFor = token === ts.SyntaxKind.ForKeyword;
    } else if (prevWasFor && token === ts.SyntaxKind.AwaitKeyword) {
      controlFlowParenPending = true;
      prevWasFor = false;
    } else {
      controlFlowParenPending = false;
      prevWasFor = false;
    }

    if (token === ts.SyntaxKind.OpenBracketToken) {
      bracketDepth += 1;
    } else if (token === ts.SyntaxKind.CloseBracketToken) {
      bracketDepth = Math.max(0, bracketDepth - 1);

      if (currentFrame !== undefined && currentFrame.inReturnType && bracketDepth < currentFrame.returnTypeBracketBase) {
        currentFrame.inReturnType = false;
      }
    }

    let closedBlockBrace = false;

    if (token === ts.SyntaxKind.OpenBraceToken) {
      stack.push({
        kind: classifyOpenBrace(
          stack,
          parenStack.length,
          bracketDepth,
          prevToken,
          prevPrevToken,
          prevColonWasTernary,
        ),
        parenBase: parenStack.length,
        bracketBase: bracketDepth,
        ternaryDepth: 0,
        inReturnType: false,
        returnTypeParenBase: parenStack.length,
        returnTypeBracketBase: bracketDepth,
        pendingHeaders: [],
      });
    } else if (token === ts.SyntaxKind.TemplateHead) {
      stack.push({
        kind: "template",
        parenBase: parenStack.length,
        bracketBase: bracketDepth,
        ternaryDepth: 0,
        inReturnType: false,
        returnTypeParenBase: parenStack.length,
        returnTypeBracketBase: bracketDepth,
        pendingHeaders: [],
      });
    } else if (token === ts.SyntaxKind.CloseBraceToken) {
      if (stack.at(-1)?.kind === "template") {
        token = scanner.reScanTemplateToken(false);

        if (token === ts.SyntaxKind.TemplateTail) {
          stack.pop();

          if (stack.length === 0) return open + scanner.getTextPos();
        }
      } else {
        const popped = stack.pop();
        closedBlockBrace = popped?.kind === "block";

        if (stack.length === 0) return open + scanner.getTextPos();
      }
    }

    prevPrevToken = prevToken;
    prevToken = token;
    prevClosedControlFlowParen = closedControlFlowParen;
    prevClosedBlockBrace = closedBlockBrace;
    prevColonWasTernary = colonWasTernary;
    prevAsyncWasExprPos = asyncWasExprPos;
  }
}

function skipBraces(content: string, open: number): number {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    content.slice(open),
  );

  return scanBalancedJs(content, open, [], ts.SyntaxKind.Unknown, scanner);
}

interface ScannedTemplateLiteral {
  readonly end: number;
  readonly staticValue: string | null;
}

function skipTemplateLiteral(
  content: string,
  open: number,
): ScannedTemplateLiteral {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    content.slice(open),
  );

  const first = scanner.scan();

  if (first === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
    return { end: open + scanner.getTextPos(), staticValue: scanner.getTokenValue() };
  }

  if (first !== ts.SyntaxKind.TemplateHead) {
    return { end: content.length, staticValue: null };
  }

  return {
    end: scanBalancedJs(content, open, ["template"], first, scanner),
    staticValue: null,
  };
}

function extractRcdataExpressions(content: string, from: number, lowerTag: string, blocks: ScriptBlock[]): number {
  const closePattern = new RegExp(`</${lowerTag}\\b[^>]*>`, "iu");
  let cursor = from;

  while (cursor < content.length) {
    const closeMatch = closePattern.exec(content.slice(cursor));
    const closeAt = closeMatch === null ? content.length : cursor + closeMatch.index;
    const nextBrace = content.indexOf("{", cursor);

    if (nextBrace !== -1 && nextBrace < closeAt) {
      const end = skipBraces(content, nextBrace);
      blocks.push({ code: wrapExpressionBlock(content.slice(nextBrace, end)), start: nextBrace, browser: false, tsx: true });
      cursor = end;
      continue;
    }

    return closeMatch === null ? content.length : closeAt + closeMatch[0].length;
  }

  return content.length;
}

function skipSpace(content: string, index: number): number {
  let next = index;

  while (/\s/u.test(content[next] ?? "")) next += 1;

  return next;
}

function readTag(content: string, from: number, blocks: ScriptBlock[]) {
  const attributes = new Map<string, string | null>();
  let index = from;

  while (index < content.length) {
    if (content[index] === ">") return { attributes, end: index + 1, selfClosing: false };

    if (content.startsWith("/>", index)) return { attributes, end: index + 2, selfClosing: true };

    if (content[index] === "{") {
      const end = skipBraces(content, index);
      blocks.push({ code: wrapExpressionBlock(content.slice(index, end)), start: index, browser: false, tsx: true });
      attributes.set("{...}", null);
      index = end;
      continue;
    }

    ATTRIBUTE_NAME.lastIndex = index;
    const name = ATTRIBUTE_NAME.exec(content)?.[0];

    if (name === undefined) {
      index += 1;
      continue;
    }

    index = skipSpace(content, ATTRIBUTE_NAME.lastIndex);

    if (content[index] !== "=") {
      attributes.set(name, null);
      continue;
    }

    index = skipSpace(content, index + 1);
    const quote = content[index] ?? "";

    if (quote === "\"" || quote === "'") {
      const close = content.indexOf(quote, index + 1);
      const end = close === -1 ? content.length : close;
      attributes.set(name, content.slice(index + 1, end));
      index = end + 1;
    } else if (quote === "`") {
      const template = skipTemplateLiteral(content, index);
      blocks.push({ code: `(${content.slice(index, template.end)})`, start: index, browser: false, tsx: true });
      attributes.set(name, template.staticValue);
      index = template.end;
    } else if (quote === "{") {
      const end = skipBraces(content, index);
      blocks.push({ code: wrapExpressionBlock(content.slice(index, end)), start: index, browser: false, tsx: true });
      attributes.set(name, null);
      index = end;
    } else {
      UNQUOTED_VALUE.lastIndex = index;
      attributes.set(name, UNQUOTED_VALUE.exec(content)?.[0] ?? null);
      index = Math.max(UNQUOTED_VALUE.lastIndex, index + 1);
    }
  }

  return { attributes, end: content.length, selfClosing: false };
}

function astroBlocks(content: string): ScriptBlock[] {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
  const blocks: ScriptBlock[] = frontmatter === null ? [] : [{ code: frontmatter[1] ?? "", start: content.indexOf("\n") + 1, browser: false }];
  let index = frontmatter === null ? 0 : frontmatter[0].length;

  while (index < content.length) {
    const nextTag = content.indexOf("<", index);
    const nextBrace = content.indexOf("{", index);

    if (nextTag === -1 && nextBrace === -1) break;

    if (nextBrace !== -1 && (nextTag === -1 || nextBrace < nextTag)) {
      const end = skipBraces(content, nextBrace);
      blocks.push({ code: wrapExpressionBlock(content.slice(nextBrace, end)), start: nextBrace, browser: false, tsx: true });
      index = end;
      continue;
    }

    const open = nextTag;

    if (content.startsWith("<!--", open)) {
      const close = content.indexOf("-->", open + 4);
      index = close === -1 ? content.length : close + 3;
      continue;
    }

    TAG_NAME.lastIndex = open;
    const name = TAG_NAME.exec(content)?.[1];

    if (name === undefined) {
      index = open + 1;
      continue;
    }

    const tag = readTag(content, TAG_NAME.lastIndex, blocks);
    const lowerName = name.toLowerCase();
    const isJsScript = lowerName === "script" && isJavaScriptScriptType(tag.attributes.get("type"));
    const src = tag.attributes.get("src");
    index = tag.end;

    if (isJsScript && src !== undefined && src !== null) blocks.push({ code: `import ${JSON.stringify(src)};`, start: open, browser: true });

    if (tag.selfClosing || (!RAW_TEXT_TAGS.has(lowerName) && !tag.attributes.has("is:raw"))) continue;

    if (RCDATA_EXPRESSION_TAGS.has(lowerName) && !tag.attributes.has("is:raw")) {
      index = extractRcdataExpressions(content, index, lowerName, blocks);
      continue;
    }

    const closePattern = new RegExp(`</${lowerName}\\b[^>]*>`, "iu");
    const closeMatch = closePattern.exec(content.slice(index));
    const bodyEnd = closeMatch === null ? content.length : index + closeMatch.index;
    const body = content.slice(index, bodyEnd);

    if (isJsScript && body.trim().length > 0) blocks.push({ code: body, start: index, browser: true });

    index = closeMatch === null ? content.length : bodyEnd + closeMatch[0].length;
  }

  return blocks;
}

function unwrapComment(tokenText: string): string {
  if (tokenText.startsWith("//")) return tokenText.slice(2).trim();

  if (tokenText.startsWith("/*")) {
    return tokenText
      .slice(2, tokenText.endsWith("*/") ? -2 : tokenText.length)
      .split(/\r?\n/u)
      .map(line => line.replace(/^\s*\*?\s?/u, "").trim())
      .filter(line => line.length > 0)
      .join(" ");
  }

  return tokenText.trim();
}

function scanComments(sourceFile: ts.SourceFile, text: string, lineOffset: number): CommentRecord[] {
  const seenPos = new Set<number>();
  const records: Array<CommentRecord & { readonly pos: number }> = [];

  const addRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
    if (ranges === undefined) return;

    for (const range of ranges) {
      if (seenPos.has(range.pos)) continue;

      seenPos.add(range.pos);
      const startLine = sourceFile.getLineAndCharacterOfPosition(range.pos).line + 1 + lineOffset;
      const endLine = sourceFile.getLineAndCharacterOfPosition(Math.max(range.pos, range.end - 1)).line + 1 + lineOffset;

      records.push({
        pos: range.pos,
        line: startLine,
        endLine,
        body: unwrapComment(text.slice(range.pos, range.end)),
      });
    }
  };

  const walk = (node: ts.Node): void => {
    addRanges(ts.getLeadingCommentRanges(text, node.pos));
    addRanges(ts.getTrailingCommentRanges(text, node.end));

    if (
      ts.isJsxElement(node)
      && ts.isIdentifier(node.openingElement.tagName)
      && node.openingElement.tagName.text.toLowerCase() === "script"
      && isJavaScriptScriptType(readJsxScriptAttributes(node.openingElement.attributes).type)
    ) {
      walk(node.openingElement);
      walk(node.closingElement);

      return;
    }

    for (const child of node.getChildren(sourceFile)) {
      walk(child);
    }
  };

  walk(sourceFile);
  records.sort((left, right) => left.pos - right.pos);

  return records.map(record => ({
    line: record.line,
    endLine: record.endLine,
    body: record.body,
  }));
}

function isDirectiveComment(body: string): boolean {
  return /^(?:@ts-(?:ignore|nocheck|expect-error)\b|(?:oxlint|eslint)-disable(?:-(?:next-line|line))?\b)/u.test(body);
}

function precedingReasonComment(comments: readonly CommentRecord[], directiveIndex: number): string {
  const current = comments[directiveIndex];

  if (current === undefined) return "";

  let expectedEndLine = current.line - 1;
  const parts: string[] = [];

  for (let index = directiveIndex - 1; index >= 0; index -= 1) {
    const candidate = comments[index];

    if (candidate === undefined || candidate.endLine !== expectedEndLine) break;

    if (isDirectiveComment(candidate.body)) break;

    parts.unshift(candidate.body);
    expectedEndLine = candidate.line - 1;
  }

  return parts.join(" ").trim();
}

function extractBypassDirectives(comments: readonly CommentRecord[]): BypassDirective[] {
  const directives: BypassDirective[] = [];

  for (let index = 0; index < comments.length; index += 1) {
    const comment = comments[index];

    if (comment === undefined) continue;

    const tsMatch = /^(@ts-ignore|@ts-nocheck|@ts-expect-error)\b(.*)$/u.exec(comment.body);

    if (tsMatch !== null) {
      const directive = tsMatch[1];

      if (directive === "@ts-ignore" || directive === "@ts-nocheck" || directive === "@ts-expect-error") {
        const inlineReason = (tsMatch[2] ?? "").replace(/^[\s:—-]+/u, "").trim();

        directives.push({
          kind: "ts-directive",
          directive,
          reason: inlineReason,
          line: comment.line,
        });
      }

      continue;
    }

    const lintMatch = /^(oxlint|eslint)-disable(?:-(next-line|line))?(?:\s+([\s\S]*))?$/u.exec(comment.body);

    if (lintMatch === null) continue;

    const tool = lintMatch[1] === "oxlint" ? "oxlint" : "eslint";

    const scope = Match.value(lintMatch[2]).pipe(
      Match.withReturnType<"block" | "line" | "next-line">(),
      Match.when("next-line", () => "next-line"),
      Match.when("line", () => "line"),
      Match.orElse(() => "block"),
    );

    const tail = (lintMatch[3] ?? "").trim();
    const separator = tail.indexOf("--");
    const rulesPart = separator === -1 ? tail : tail.slice(0, separator).trim();
    const inlineReason = separator === -1 ? "" : tail.slice(separator + 2).trim();
    const rules: string[] = [];

    for (const token of rulesPart.split(/[\s,]+/u)) {
      if (/^[a-z0-9@][a-z0-9._/-]*$/iu.test(token)) rules.push(token);
    }

    const reason = inlineReason.length > 0 ? inlineReason : precedingReasonComment(comments, index);

    directives.push({
      kind: "lint-disable",
      tool,
      scope,
      rules,
      reason,
      line: comment.line,
    });
  }

  return directives;
}

function hasSafetyCommentForLine(comments: readonly CommentRecord[], line: number): boolean {
  for (const comment of comments) {
    if (comment.endLine !== line && comment.endLine !== line - 1 && comment.line !== line) continue;

    const match = /\bSAFETY\s*:\s*(.+)$/u.exec(comment.body);

    if (match !== null && hasSubstantiveReason(match[1] ?? "")) return true;
  }

  return false;
}

function isNestedInsideAsExpression(node: ts.AsExpression): boolean {
  let child: ts.Node = node;
  let current: ts.Node | undefined = node.parent;

  while (current !== undefined && ts.isParenthesizedExpression(current)) {
    child = current;
    current = current.parent;
  }

  return current !== undefined && ts.isAsExpression(current) && current.expression === child;
}

function isTypeOnlyImportDeclaration(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;

  if (clause === undefined) return false;

  if (clause.isTypeOnly) return true;

  if (clause.name !== undefined) return false;

  const bindings = clause.namedBindings;

  if (bindings === undefined || !ts.isNamedImports(bindings) || bindings.elements.length === 0) return false;

  return bindings.elements.every(element => element.isTypeOnly);
}

function isTypeOnlyExportDeclaration(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;

  const clause = node.exportClause;

  if (clause === undefined || !ts.isNamedExports(clause) || clause.elements.length === 0) return false;

  return clause.elements.every(element => element.isTypeOnly);
}

function declarationNames(node: ts.ImportDeclaration | ts.ExportDeclaration): string[] {
  if (ts.isExportDeclaration(node)) {
    const clause = node.exportClause;

    return clause === undefined || ts.isNamespaceExport(clause) ? ["*"] : clause.elements.map(element => (element.propertyName ?? element.name).text);
  }

  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  const names = clause?.name === undefined ? [] : ["default"];

  if (bindings === undefined) return names;

  return ts.isNamespaceImport(bindings) ? [...names, "*"] : [...names, ...bindings.elements.map(element => (element.propertyName ?? element.name).text)];
}

function importTypeName(node: ts.ImportTypeNode): string {
  let qualifier = node.qualifier;

  while (qualifier !== undefined && ts.isQualifiedName(qualifier)) qualifier = qualifier.left;

  return qualifier?.text ?? "*";
}

function staticMember(access: ts.Expression) {
  if (ts.isPropertyAccessExpression(access)) return { object: access.expression, key: access.name.text };

  if (ts.isElementAccessExpression(access) && ts.isStringLiteralLike(access.argumentExpression)) {
    return { object: access.expression, key: access.argumentExpression.text };
  }
}

function runtimeCall(access: ts.Expression): string | undefined {
  const member = staticMember(access);

  if (!member) return;

  const { object, key } = member;
  const parent = staticMember(object);

  const owner = ts.isIdentifier(object) ? object.text
    : parent && ts.isIdentifier(parent.object) && parent.object.text === "globalThis" ? parent.key : undefined;

  if (owner === undefined) return;

  const name = owner + "." + key;

  if (name === "JSON.parse" || name === "crypto.randomUUID" || owner === "console") return name;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;

  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }

  return current;
}

function isModulePackageSpecifier(specifier: string): boolean {
  return specifier === "node:module" || specifier === "module";
}

function bindingPropertyName(element: ts.BindingElement): string | undefined {
  if (element.propertyName === undefined) {
    return ts.isIdentifier(element.name) ? element.name.text : undefined;
  }

  if (ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName)) {
    return element.propertyName.text;
  }

  if (ts.isComputedPropertyName(element.propertyName)) {
    const inner = unwrapExpression(element.propertyName.expression);

    return ts.isStringLiteralLike(inner) ? inner.text : undefined;
  }

  return undefined;
}

interface BindingFlags {
  moduleNamespace: boolean;
  createRequire: boolean;
  requireFn: boolean;
}

interface LexicalScope {
  readonly parent: LexicalScope | null;
  readonly kind: "function" | "block";
  readonly bindings: Map<string, BindingFlags>;
}

function createScope(parent: LexicalScope | null, kind: "function" | "block"): LexicalScope {
  return { parent, kind, bindings: new Map() };
}

function nearestFunctionScope(scope: LexicalScope): LexicalScope {
  let current = scope;

  while (current.kind !== "function" && current.parent !== null) {
    current = current.parent;
  }

  return current;
}

function ensureBinding(scope: LexicalScope, name: string): BindingFlags {
  const existing = scope.bindings.get(name);

  if (existing !== undefined) return existing;

  const fresh: BindingFlags = { moduleNamespace: false, createRequire: false, requireFn: false };
  scope.bindings.set(name, fresh);

  return fresh;
}

function lookupBinding(scope: LexicalScope, name: string): BindingFlags | null {
  let current: LexicalScope | null = scope;

  while (current !== null) {
    const found = current.bindings.get(name);

    if (found !== undefined) return found;

    current = current.parent;
  }

  return null;
}

function registerBindingNames(name: ts.BindingName, targetScope: LexicalScope): void {
  if (ts.isIdentifier(name)) {
    ensureBinding(targetScope, name.text);

    return;
  }

  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element)) {
      registerBindingNames(element.name, targetScope);
    }
  }
}

function propertyKeyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;

  if (ts.isComputedPropertyName(name)) {
    const inner = unwrapExpression(name.expression);

    return ts.isStringLiteralLike(inner) ? inner.text : undefined;
  }

  return undefined;
}

function assignmentTargetIdentifier(expr: ts.Expression): ts.Identifier | undefined {
  const unwrapped = unwrapExpression(expr);

  if (ts.isIdentifier(unwrapped)) return unwrapped;

  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return assignmentTargetIdentifier(unwrapped.left);
  }

  return undefined;
}

interface JsxScriptAttributes {
  src?: string;
  type?: string;
}

interface RequireMatcher {
  readonly isRequireCallee: (expr: ts.Expression, scope: LexicalScope) => boolean;
  readonly scopeOf: (node: ts.Node) => LexicalScope;
}

function readJsxScriptAttributes(attributes: ts.JsxAttributes): JsxScriptAttributes {
  const result: JsxScriptAttributes = {};

  for (const prop of attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue;

    const attrName = prop.name.text.toLowerCase();

    if (attrName !== "src" && attrName !== "type") continue;

    const init = prop.initializer;
    let value: string | undefined;

    if (init !== undefined) {
      if (ts.isStringLiteral(init)) {
        value = init.text;
      } else if (ts.isJsxExpression(init) && init.expression !== undefined) {
        const inner = unwrapExpression(init.expression);

        if (ts.isStringLiteralLike(inner)) value = inner.text;
      }
    }

    if (value !== undefined) {
      if (attrName === "src") result.src = value;
      else result.type = value;
    }
  }

  return result;
}

function hasDeclareModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node)
    && (ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword) ?? false);
}

function createRequireMatcher(sourceFile: ts.SourceFile): RequireMatcher {
  const rootScope = createScope(null, "function");
  const nodeScopes = new Map<ts.Node, LexicalScope>();
  const bindingInits: { readonly name: ts.BindingName; readonly init: ts.Expression; readonly scope: LexicalScope }[] = [];
  const assignments: { readonly left: ts.Identifier | ts.ObjectLiteralExpression; readonly value: ts.Expression; readonly scope: LexicalScope }[] = [];

  const collectNestedBindingDefaults = (name: ts.BindingName, scope: LexicalScope): void => {
    if (ts.isIdentifier(name)) return;

    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;

      if (element.initializer !== undefined) {
        bindingInits.push({ name: element.name, init: element.initializer, scope });
      }

      collectNestedBindingDefaults(element.name, scope);
    }
  };

  const isModuleNamespace = (expr: ts.Expression, scope: LexicalScope): boolean => {
    const target = unwrapExpression(expr);

    if (ts.isAwaitExpression(target)) return isModuleNamespace(target.expression, scope);

    if (ts.isIdentifier(target)) return lookupBinding(scope, target.text)?.moduleNamespace === true;

    const member = staticMember(target);

    if (
      member !== undefined
      && (member.key === "default" || member.key === "Module")
      && isModuleNamespace(member.object, scope)
    ) {
      return true;
    }

    if (ts.isCallExpression(target) && target.arguments.length > 0) {
      const callee = unwrapExpression(target.expression);
      const firstArg = target.arguments[0];
      const unwrappedArg = firstArg === undefined ? undefined : unwrapExpression(firstArg);

      if (
        unwrappedArg !== undefined
        && ts.isStringLiteralLike(unwrappedArg)
        && isModulePackageSpecifier(unwrappedArg.text)
        && (callee.kind === ts.SyntaxKind.ImportKeyword || isRequireCallee(callee, scope))
      ) {
        return true;
      }
    }

    return false;
  };

  const isCreateRequireCallee = (expr: ts.Expression, scope: LexicalScope): boolean => {
    const target = unwrapExpression(expr);

    if (ts.isIdentifier(target)) return lookupBinding(scope, target.text)?.createRequire === true;

    const member = staticMember(target);

    return member !== undefined && member.key === "createRequire" && isModuleNamespace(member.object, scope);
  };

  const isRequireCallee = (expr: ts.Expression, scope: LexicalScope): boolean => {
    const target = unwrapExpression(expr);

    if (ts.isIdentifier(target)) {
      const binding = lookupBinding(scope, target.text);

      if (binding !== null) return binding.requireFn;

      return target.text === "require";
    }

    const member = staticMember(target);

    if (member !== undefined && member.key === "require") {
      const owner = unwrapExpression(member.object);

      if (ts.isIdentifier(owner) && owner.text === "module" && lookupBinding(scope, "module") === null) {
        return true;
      }
    }

    return ts.isCallExpression(target) && isCreateRequireCallee(target.expression, scope);
  };

  const collect = (node: ts.Node, scope: LexicalScope): void => {
    nodeScopes.set(node, scope);

    if (hasDeclareModifier(node)) return;

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const isModule = isModulePackageSpecifier(node.moduleSpecifier.text);

      if (clause !== undefined && !clause.isTypeOnly) {
        if (clause.name !== undefined) {
          const binding = ensureBinding(rootScope, clause.name.text);

          if (isModule) binding.moduleNamespace = true;
        }

        const bindings = clause.namedBindings;

        if (bindings !== undefined) {
          if (ts.isNamespaceImport(bindings)) {
            const binding = ensureBinding(rootScope, bindings.name.text);

            if (isModule) binding.moduleNamespace = true;
          } else {
            for (const element of bindings.elements) {
              if (element.isTypeOnly) continue;

              const binding = ensureBinding(rootScope, element.name.text);

              if (!isModule) continue;

              const imported = (element.propertyName ?? element.name).text;

              if (imported === "createRequire") binding.createRequire = true;
              else if (imported === "default" || imported === "Module") binding.moduleNamespace = true;
            }
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) {
      const binding = ensureBinding(rootScope, node.name.text);

      if (ts.isExternalModuleReference(node.moduleReference)) {
        const ref = unwrapExpression(node.moduleReference.expression);

        if (ts.isStringLiteralLike(ref) && isModulePackageSpecifier(ref.text)) {
          binding.moduleNamespace = true;
        }
      }
    } else if (ts.isVariableDeclarationList(node)) {
      const isBlockScoped = (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0;
      const ownerScope = isBlockScoped ? scope : nearestFunctionScope(scope);

      for (const decl of node.declarations) {
        registerBindingNames(decl.name, ownerScope);
        collectNestedBindingDefaults(decl.name, scope);

        if (decl.initializer !== undefined) {
          bindingInits.push({ name: decl.name, init: decl.initializer, scope });
        }
      }
    } else if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && (ts.isIdentifier(node.left) || ts.isObjectLiteralExpression(node.left))
    ) {
      assignments.push({ left: node.left, value: node.right, scope });
    }

    if (
      ts.isFunctionDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isMethodDeclaration(node)
      || ts.isConstructorDeclaration(node)
      || ts.isGetAccessorDeclaration(node)
      || ts.isSetAccessorDeclaration(node)
    ) {
      if (ts.isFunctionDeclaration(node) && node.body === undefined) return;

      if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
        ensureBinding(scope, node.name.text);
      }

      const fnScope = createScope(scope, "function");

      if (ts.isFunctionExpression(node) && node.name !== undefined) {
        ensureBinding(fnScope, node.name.text);
      }

      for (const param of node.parameters) {
        registerBindingNames(param.name, fnScope);
        collectNestedBindingDefaults(param.name, fnScope);

        if (param.initializer !== undefined) {
          bindingInits.push({ name: param.name, init: param.initializer, scope: fnScope });
        }
      }

      ts.forEachChild(node, child => collect(child, fnScope));

      return;
    }

    if (ts.isCatchClause(node)) {
      const catchScope = createScope(scope, "block");

      if (node.variableDeclaration !== undefined) {
        registerBindingNames(node.variableDeclaration.name, catchScope);
      }

      ts.forEachChild(node, child => collect(child, catchScope));

      return;
    }

    if (
      ts.isBlock(node)
      || ts.isForStatement(node)
      || ts.isForInStatement(node)
      || ts.isForOfStatement(node)
      || ts.isCaseBlock(node)
    ) {
      const blockScope = createScope(scope, "block");
      ts.forEachChild(node, child => collect(child, blockScope));

      return;
    }

    ts.forEachChild(node, child => collect(child, scope));
  };

  collect(sourceFile, rootScope);

  const trackBinding = (name: string, value: ts.Expression, scope: LexicalScope): boolean => {
    const binding = lookupBinding(scope, name);

    if (binding === null) return false;

    let changed = false;

    if (isModuleNamespace(value, scope) && !binding.moduleNamespace) {
      binding.moduleNamespace = true;
      changed = true;
    }

    if (isCreateRequireCallee(value, scope) && !binding.createRequire) {
      binding.createRequire = true;
      changed = true;
    }

    if (isRequireCallee(value, scope) && !binding.requireFn) {
      binding.requireFn = true;
      changed = true;
    }

    return changed;
  };

  const trackFromModuleNamespacePattern = (pattern: ts.ObjectBindingPattern, scope: LexicalScope): boolean => {
    let changed = false;

    for (const element of pattern.elements) {
      const key = bindingPropertyName(element);

      if (key === "createRequire" && ts.isIdentifier(element.name)) {
        const binding = lookupBinding(scope, element.name.text);

        if (binding !== null && !binding.createRequire) {
          binding.createRequire = true;
          changed = true;
        }
      } else if (key === "default" || key === "Module") {
        if (ts.isIdentifier(element.name)) {
          const binding = lookupBinding(scope, element.name.text);

          if (binding !== null && !binding.moduleNamespace) {
            binding.moduleNamespace = true;
            changed = true;
          }
        } else if (ts.isObjectBindingPattern(element.name)) {
          if (trackFromModuleNamespacePattern(element.name, scope)) changed = true;
        }
      }
    }

    return changed;
  };

  let changed = true;

  while (changed) {
    changed = false;

    for (const { name, init, scope } of bindingInits) {
      if (ts.isIdentifier(name)) {
        if (trackBinding(name.text, init, scope)) changed = true;
      } else if (ts.isObjectBindingPattern(name) && isModuleNamespace(init, scope)) {
        if (trackFromModuleNamespacePattern(name, scope)) changed = true;
      }
    }

    for (const assignment of assignments) {
      if (ts.isIdentifier(assignment.left)) {
        if (trackBinding(assignment.left.text, assignment.value, assignment.scope)) changed = true;
      } else if (isModuleNamespace(assignment.value, assignment.scope)) {
        for (const prop of assignment.left.properties) {
          let key: string | undefined;
          let targetId: ts.Identifier | undefined;

          if (ts.isShorthandPropertyAssignment(prop)) {
            key = prop.name.text;
            targetId = prop.name;
          } else if (ts.isPropertyAssignment(prop)) {
            key = propertyKeyName(prop.name);
            targetId = assignmentTargetIdentifier(prop.initializer);
          }

          if (targetId === undefined) continue;

          const binding = lookupBinding(assignment.scope, targetId.text);

          if (binding === null) continue;

          if (key === "createRequire" && !binding.createRequire) {
            binding.createRequire = true;
            changed = true;
          } else if ((key === "default" || key === "Module") && !binding.moduleNamespace) {
            binding.moduleNamespace = true;
            changed = true;
          }
        }
      }
    }
  }

  return {
    isRequireCallee,
    scopeOf: (node: ts.Node) => nodeScopes.get(node) ?? rootScope,
  };
}

function analyzeBlock(path: string, block: ScriptBlock, lineOffset: number, isProduction: boolean, isTest: boolean) {
  const virtualFileName = path.endsWith(".astro") ? `${path}${block.tsx ? ".tsx" : ".ts"}` : path;
  const sourceFile = ts.createSourceFile(virtualFileName, block.code, ts.ScriptTarget.Latest, true);
  const comments = scanComments(sourceFile, block.code, lineOffset);
  const bypasses = extractBypassDirectives(comments);
  const { isRequireCallee, scopeOf } = createRequireMatcher(sourceFile);
  const imports: ImportReference[] = [];
  const typeEscapes: TypeEscape[] = [];
  const toolLiterals: number[] = [];
  const objectSchemas: number[] = [];
  const runtimeCalls: RuntimeCall[] = [];

  const lineOf = (node: ts.Node): number =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1 + lineOffset;

  const addImport = (specifier: string, kind: ImportReference["kind"], typeOnly: boolean, names: readonly string[], node: ts.Node): void => {
    imports.push({ specifier, kind, typeOnly, names, browser: block.browser, line: lineOf(node) });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;

      if (ts.isIdentifier(opening.tagName) && opening.tagName.text.toLowerCase() === "script") {
        const attrs = readJsxScriptAttributes(opening.attributes);

        if (isJavaScriptScriptType(attrs.type)) {
          if (attrs.src !== undefined) {
            imports.push({
              specifier: attrs.src,
              kind: "import",
              typeOnly: false,
              names: [],
              browser: true,
              line: lineOf(opening),
            });
          }

          if (ts.isJsxElement(node)) {
            const bodyStart = node.openingElement.end;
            const bodyEnd = node.closingElement.getStart(sourceFile);
            const body = block.code.slice(bodyStart, bodyEnd);

            if (body.trim().length > 0) {
              const bodyLineOffset =
                sourceFile.getLineAndCharacterOfPosition(bodyStart).line + lineOffset;

              const nested = analyzeBlock(
                path,
                { code: body, start: block.start + bodyStart, browser: true },
                bodyLineOffset,
                isProduction,
                isTest,
              );

              imports.push(...nested.imports);
              bypasses.push(...nested.bypasses);
              typeEscapes.push(...nested.typeEscapes);
              toolLiterals.push(...nested.toolLiterals);
              objectSchemas.push(...nested.objectSchemas);
              runtimeCalls.push(...nested.runtimeCalls);
            }
          }
        }
      }
    }

    if (isProduction && ts.isCallExpression(node)) {
      const name = runtimeCall(node.expression);

      if (name !== undefined) runtimeCalls.push({ name, line: lineOf(node) });
    }

    if (isProduction && path.startsWith("apps/bot/src/") && ts.isObjectLiteralExpression(node)) {
      const keys = node.properties.map(({ name }) =>
        name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : undefined);

      if (keys.includes("definition") && keys.includes("run")) toolLiterals.push(lineOf(node));

      const type = node.properties[keys.indexOf("type")];

      if (keys.includes("properties") && type && ts.isPropertyAssignment(type)
        && ts.isStringLiteralLike(type.initializer) && type.initializer.text === "object") {
        objectSchemas.push(lineOf(node));
      }
    }

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      addImport(node.moduleSpecifier.text, "import", isTypeOnlyImportDeclaration(node), declarationNames(node), node);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const refExpr = unwrapExpression(node.moduleReference.expression);

      if (ts.isStringLiteralLike(refExpr)) {
        addImport(refExpr.text, "import", node.isTypeOnly, ["*"], node);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      addImport(node.moduleSpecifier.text, "export", isTypeOnlyExportDeclaration(node), declarationNames(node), node);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      addImport(node.argument.literal.text, "import", true, [importTypeName(node)], node);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = unwrapExpression(node.expression);

      if (callee.kind === ts.SyntaxKind.ImportKeyword || isRequireCallee(callee, scopeOf(node))) {
        const firstArg = node.arguments[0];
        const unwrappedArg = firstArg === undefined ? undefined : unwrapExpression(firstArg);

        if (unwrappedArg !== undefined && ts.isStringLiteralLike(unwrappedArg)) {
          addImport(unwrappedArg.text, "dynamic-import", false, ["*"], node);
        }
      }
    }

    if ((isProduction || isTest) && ts.isNonNullExpression(node)) {
      typeEscapes.push({
        kind: "non-null",
        line: lineOf(node),
        detail: `Non-null assertion \`${node.getText(sourceFile)}\` bypasses nullability checks.`,
      });
    } else if (isProduction) {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        typeEscapes.push({
          kind: "any",
          line: lineOf(node),
          detail: "Explicit `any` type bypasses static type checks.",
        });
      } else if (ts.isAsExpression(node)) {
        const isConstAssertion = ts.isTypeReferenceNode(node.type)
          && ts.isIdentifier(node.type.typeName)
          && node.type.typeName.text === "const";

        if (!isConstAssertion && !isNestedInsideAsExpression(node)) {
          const line = lineOf(node);
          let inner: ts.Expression = node.expression;

          while (ts.isParenthesizedExpression(inner)) {
            inner = inner.expression;
          }

          if (ts.isAsExpression(inner)) {
            typeEscapes.push({
              kind: "double-assertion",
              line,
              detail: "Chained type assertion bypasses assignability checks.",
            });
          } else if (!hasSafetyCommentForLine(comments, line)) {
            typeEscapes.push({
              kind: "unreasoned-assertion",
              line,
              detail: `Type assertion \`as ${node.type.getText(sourceFile)}\` requires a substantive SAFETY: comment.`,
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return { imports, bypasses, typeEscapes, toolLiterals, objectSchemas, runtimeCalls };
}

export function analyzeSource(input: SourceInput): AnalyzedModule {
  const path = normalizeRepoPath(input.path);
  const layer = classifyLayer(path);
  const isProduction = isProductionLayer(layer);
  const blocks = path.endsWith(".astro") ? astroBlocks(input.content) : [{ code: input.content, start: 0, browser: layer === "site-client" }];

  const results = blocks.map(block => analyzeBlock(
    path, block, input.content.slice(0, block.start).split("\n").length - 1, isProduction, layer === "test",
  ));

  return {
    path,
    workspace: classifyWorkspace(path),
    layer,
    isProduction,
    imports: results.flatMap(block => block.imports),
    bypasses: results.flatMap(block => block.bypasses),
    typeEscapes: results.flatMap(block => block.typeEscapes),
    toolLiterals: results.flatMap(block => block.toolLiterals),
    objectSchemas: results.flatMap(block => block.objectSchemas),
    runtimeCalls: results.flatMap(block => block.runtimeCalls),
  };
}
