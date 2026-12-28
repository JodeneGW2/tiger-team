import path from "node:path";
import ts from "typescript";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Cause, Config, Effect, FileSystem, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { isTigerVendoredFile } from "./config.ts";

export type SuppressionKind = "added" | "broadened";

export interface Suppression {
  readonly directive: string;
  readonly file: string;
  readonly kind: SuppressionKind;
  readonly line: number;
  readonly reason: string;
}

interface DiffLine {
  readonly file: string;
  readonly hunk: number;
  readonly line: number;
  readonly text: string;
}

interface ParsedDiff {
  readonly added: readonly DiffLine[];
  readonly created: ReadonlySet<string>;
  readonly deleted: ReadonlySet<string>;
  readonly removed: readonly DiffLine[];
  readonly renamedFrom: ReadonlyMap<string, string>;
}

interface Directive extends DiffLine {
  readonly family: "effect" | "go" | "lint" | "shellcheck" | "ts";
  readonly rules: ReadonlyMap<string, number>;
  readonly scope: number;
  readonly shown: string;
  readonly reason: string;
  readonly signature: string;
}

interface ConfigEntry extends DiffLine {
  readonly key: string;
  readonly looseness: number;
  readonly newlyLoose: boolean;
  readonly shown: string;
}

const hunkHeader = /^@@ -(?<old>\d+)(?:,\d+)? \+(?<new>\d+)(?:,\d+)? @@/u;

export const parseDiff = (diff: string): ParsedDiff => {
  const added: DiffLine[] = [];
  const removed: DiffLine[] = [];
  const created = new Set<string>();
  const deleted = new Set<string>();
  const renamedFrom = new Map<string, string>();
  let file = "";
  let oldPath = "";
  let renameFrom = "";
  let inHunk = false;
  let hunk = 0;
  let oldLine = 0;
  let newLine = 0;

  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) {
      inHunk = false;
      file = "";
      oldPath = "";
      renameFrom = "";
      continue;
    }

    if (!inHunk) {
      if (text.startsWith("rename from ")) {
        renameFrom = text.slice("rename from ".length);
      } else if (text.startsWith("rename to ")) {
        const target = text.slice("rename to ".length);

        if (renameFrom !== "") {
          renamedFrom.set(target, renameFrom);
        }
      } else if (text.startsWith("--- ")) {
        oldPath = text.slice(4).replace(/^a\//u, "");
      } else if (text.startsWith("+++ ")) {
        const target = text.slice(4);
        file = target === "/dev/null" ? oldPath : target.replace(/^b\//u, "");

        if (target === "/dev/null") {
          deleted.add(file);
        } else if (oldPath === "/dev/null") {
          created.add(file);
        } else if (oldPath !== "" && oldPath !== file) {
          renamedFrom.set(file, oldPath);
        }
      }
    }

    const header = hunkHeader.exec(text)?.groups;

    if (header !== undefined) {
      inHunk = true;
      hunk += 1;
      oldLine = Number(header.old);
      newLine = Number(header.new);
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (text.startsWith("+")) {
      added.push({ file, hunk, line: newLine, text: text.slice(1) });
      newLine += 1;
    } else if (text.startsWith("-")) {
      removed.push({ file, hunk, line: oldLine, text: text.slice(1) });
      oldLine += 1;
    } else if (text.startsWith(" ")) {
      oldLine += 1;
      newLine += 1;
    }
  }

  return { added, created, deleted, removed, renamedFrom };
};

const sourceFile = /\.(?:[cm]?[jt]sx?|svelte|vue|astro)$/u;

const tsSourceFile = /\.[cm]?[jt]sx?$/u;

const isCheckedSourceFile = (file: string): boolean =>
  !isTigerVendoredFile(file) && sourceFile.test(file);

const goFile = /\.go$/u;

const isCheckedGoFile = (file: string): boolean =>
  !isTigerVendoredFile(file) && goFile.test(file);

const shellFile = /\.(?:sh|bash|zsh|ksh)$/u;

const shellShebang = /^#!\s*(?:\/usr\/bin\/env(?:\s+-\S+)*\s+|\/\S*\/)(?:ba|da|k|z|a)?sh\b/u;

const shellCommentMarker = /#/gu;

const goDirectivePattern =
  /^nolint(?::(?<rules>\s*[A-Za-z0-9_-]+(?:\s*,\s*[A-Za-z0-9_-]+)*))?(?:(?:\s*(?:\/\/|--)\s*(?<reason>.*))|(?:\s+(?<trailing>.*)))?$/u;

const directiveBody =
  /^(?:(?:oxlint|eslint)-disable(?:-next-line|-line)?\b|@effect-diagnostics(?:-next-line)?\b|@ts-(?:expect-error|ignore|nocheck)\b)/u;

const insideString = (prefix: string) => {
  const unescaped = prefix.replaceAll(/\\./gu, "");

  return ['"', "'", "`"].some(
    (quote) => unescaped.split(quote).length % 2 === 0
  );
};

interface SourceComment {
  readonly kind: "line" | "block";
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
}

const scriptKindFor = (file: string): ts.ScriptKind => {
  if (/\.tsx$/u.test(file)) {
    return ts.ScriptKind.TSX;
  }

  if (/\.jsx$/u.test(file)) {
    return ts.ScriptKind.JSX;
  }

  if (/\.[cm]?js$/u.test(file)) {
    return ts.ScriptKind.JS;
  }

  return ts.ScriptKind.TS;
};

const jsScriptTypes = new Set([
  "",
  "module",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
]);

const isJavaScriptScriptType = (typeAttr: string | undefined): boolean =>
  typeAttr === undefined || jsScriptTypes.has(typeAttr.trim().toLowerCase());

const readJsxScriptType = (attributes: ts.JsxAttributes): string | undefined => {
  for (const prop of attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name) || prop.name.text.toLowerCase() !== "type") {
      continue;
    }

    if (prop.initializer !== undefined && ts.isStringLiteral(prop.initializer)) {
      return prop.initializer.text;
    }
  }

  return undefined;
};

const scanTsComments = (
  file: string,
  source: string,
  lineOffset = 0
): readonly SourceComment[] => {
  const tree = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file)
  );
  const seenPos = new Set<number>();
  const comments: Array<SourceComment & { readonly pos: number }> = [];

  const addRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
    if (ranges === undefined) {
      return;
    }

    for (const range of ranges) {
      if (seenPos.has(range.pos)) {
        continue;
      }

      seenPos.add(range.pos);
      const startLine =
        tree.getLineAndCharacterOfPosition(range.pos).line + 1 + lineOffset;
      const endLine =
        tree.getLineAndCharacterOfPosition(Math.max(range.pos, range.end - 1))
          .line +
        1 +
        lineOffset;

      comments.push({
        pos: range.pos,
        kind:
          range.kind === ts.SyntaxKind.SingleLineCommentTrivia
            ? "line"
            : "block",
        text: source.slice(range.pos, range.end),
        startLine,
        endLine,
      });
    }
  };

  const walk = (node: ts.Node): void => {
    addRanges(ts.getLeadingCommentRanges(source, node.pos));
    addRanges(ts.getTrailingCommentRanges(source, node.end));

    if (
      ts.isJsxElement(node) &&
      ts.isIdentifier(node.openingElement.tagName) &&
      node.openingElement.tagName.text.toLowerCase() === "script" &&
      isJavaScriptScriptType(readJsxScriptType(node.openingElement.attributes))
    ) {
      walk(node.openingElement);

      const bodyStart = node.openingElement.end;
      const bodyEnd = node.closingElement.getStart(tree);
      const body = source.slice(bodyStart, bodyEnd);

      if (body.trim().length > 0) {
        const bodyLineOffset =
          tree.getLineAndCharacterOfPosition(bodyStart).line + lineOffset;

        for (const nested of scanTsComments(`${file}.ts`, body, bodyLineOffset)) {
          comments.push({ ...nested, pos: bodyStart });
        }
      }

      walk(node.closingElement);
      return;
    }

    for (const child of node.getChildren(tree)) {
      walk(child);
    }
  };

  walk(tree);
  comments.sort((left, right) => left.pos - right.pos);

  return comments;
};

interface MarkupScriptBlock {
  readonly code: string;
  readonly start: number;
  readonly virtualExt: ".ts" | ".tsx";
}

const markupRawTextTags = new Set(["script", "style", "textarea", "title"]);

const markupRcdataExpressionTags = new Set(["textarea", "title"]);

const noRegexAfterTokens = new Set<ts.SyntaxKind>([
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

const markupTagNamePattern = /<([a-zA-Z][\w:.-]*)/uy;

const withoutComments = (text: string) =>
  text.replaceAll(
    /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\*[\s\S]*?\*\/|\/\/.*$/gmu,
    (token) => (token.startsWith("/") ? "" : token)
  );

const wrapMarkupExpressionBlock = (raw: string): string => {
  const inner = raw.startsWith("{") && raw.endsWith("}") ? raw.slice(1, -1) : raw;
  const stripped = withoutComments(inner).trimStart();

  return stripped.startsWith("...") ? `({${inner}})` : `(${inner})`;
};

const controlFlowParenKeywords = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfKeyword,
  ts.SyntaxKind.WhileKeyword,
  ts.SyntaxKind.ForKeyword,
  ts.SyntaxKind.WithKeyword,
]);

const objectLiteralBeforeBraceTokens = new Set<ts.SyntaxKind>([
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

type MarkupBraceKind = "astro" | "block" | "expr-block" | "object" | "template";

interface MarkupPendingHeader {
  readonly kind: "block" | "expr-block";
  readonly parenDepth: number;
  readonly bracketDepth: number;
  angleDepth: number;
}

interface MarkupBraceFrame {
  readonly kind: MarkupBraceKind;
  readonly parenBase: number;
  readonly bracketBase: number;
  ternaryDepth: number;
  inReturnType: boolean;
  returnTypeParenBase: number;
  returnTypeBracketBase: number;
  readonly pendingHeaders: MarkupPendingHeader[];
}

const markupReturnTypeLiteralBeforeBrace = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ColonToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.CommaToken,
]);

const isMarkupStatementBodyKind = (kind: MarkupBraceKind): boolean =>
  kind === "block" || kind === "expr-block";

const isMarkupExpressionPosition = (
  stack: readonly MarkupBraceFrame[],
  parenDepth: number,
  bracketDepth: number,
  prevToken: ts.SyntaxKind,
  prevPrevToken: ts.SyntaxKind,
  prevColonWasTernary: boolean,
  forClassOrFn: boolean
): boolean => {
  const top = stack.at(-1);

  if (top === undefined) {
    return false;
  }

  if (!isMarkupStatementBodyKind(top.kind)) {
    return true;
  }

  if (parenDepth > top.parenBase || bracketDepth > top.bracketBase) {
    return true;
  }

  if (
    forClassOrFn &&
    prevToken === ts.SyntaxKind.DefaultKeyword &&
    prevPrevToken === ts.SyntaxKind.ExportKeyword
  ) {
    return false;
  }

  if (objectLiteralBeforeBraceTokens.has(prevToken)) {
    return true;
  }

  if (
    prevToken === ts.SyntaxKind.VoidKeyword &&
    prevPrevToken !== ts.SyntaxKind.ColonToken
  ) {
    return true;
  }

  if (prevToken === ts.SyntaxKind.ColonToken && prevColonWasTernary) {
    return true;
  }

  return false;
};

const classifyMarkupOpenBrace = (
  stack: readonly MarkupBraceFrame[],
  parenDepth: number,
  bracketDepth: number,
  prevToken: ts.SyntaxKind,
  prevPrevToken: ts.SyntaxKind,
  prevColonWasTernary: boolean
): MarkupBraceKind => {
  const top = stack.at(-1);

  if (top === undefined) {
    return "astro";
  }

  const atReturnTypeBase =
    top.inReturnType &&
    parenDepth === top.returnTypeParenBase &&
    bracketDepth === top.returnTypeBracketBase;

  if (atReturnTypeBase && markupReturnTypeLiteralBeforeBrace.has(prevToken)) {
    return "object";
  }

  const topHeader = top.pendingHeaders.at(-1);

  if (
    topHeader !== undefined &&
    parenDepth === topHeader.parenDepth &&
    bracketDepth === topHeader.bracketDepth &&
    topHeader.angleDepth === 0
  ) {
    top.pendingHeaders.pop();

    if (atReturnTypeBase) {
      top.inReturnType = false;
    }

    return topHeader.kind;
  }

  if (atReturnTypeBase) {
    top.inReturnType = false;

    return "block";
  }

  if (objectLiteralBeforeBraceTokens.has(prevToken)) {
    return "object";
  }

  if (
    prevToken === ts.SyntaxKind.VoidKeyword &&
    prevPrevToken !== ts.SyntaxKind.ColonToken
  ) {
    return "object";
  }

  if (
    prevToken === ts.SyntaxKind.OpenBraceToken &&
    !isMarkupStatementBodyKind(top.kind)
  ) {
    return "object";
  }

  if (
    prevToken === ts.SyntaxKind.ColonToken &&
    (!isMarkupStatementBodyKind(top.kind) || prevColonWasTernary)
  ) {
    return "object";
  }

  return "block";
};

const scanBalancedMarkupJs = (
  content: string,
  open: number,
  initialStack: readonly MarkupBraceKind[],
  initialPrevToken: ts.SyntaxKind,
  scanner: ts.Scanner
): number => {
  const stack: MarkupBraceFrame[] = initialStack.map((kind) => ({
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

    if (token === ts.SyntaxKind.EndOfFileToken) {
      return content.length;
    }

    const regexAllowedAfterPrev =
      prevToken === ts.SyntaxKind.CloseParenToken
        ? prevClosedControlFlowParen
        : prevToken === ts.SyntaxKind.CloseBraceToken
          ? prevClosedBlockBrace
          : !noRegexAfterTokens.has(prevToken);

    if (
      (token === ts.SyntaxKind.SlashToken ||
        token === ts.SyntaxKind.SlashEqualsToken) &&
      regexAllowedAfterPrev
    ) {
      token = scanner.reScanSlashToken();
    }

    const currentFrame = stack.at(-1);

    if (pendingQuestion) {
      if (
        token !== ts.SyntaxKind.ColonToken &&
        token !== ts.SyntaxKind.CommaToken &&
        token !== ts.SyntaxKind.CloseParenToken &&
        token !== ts.SyntaxKind.SemicolonToken &&
        currentFrame !== undefined
      ) {
        currentFrame.ternaryDepth += 1;
      }

      pendingQuestion = false;
    }

    let colonWasTernary = false;

    if (token === ts.SyntaxKind.QuestionToken) {
      pendingQuestion = true;
    } else if (
      token === ts.SyntaxKind.ColonToken &&
      currentFrame !== undefined &&
      currentFrame.ternaryDepth > 0
    ) {
      currentFrame.ternaryDepth -= 1;
      colonWasTernary = true;
    }

    const isPropertyAccess =
      prevToken === ts.SyntaxKind.DotToken ||
      prevToken === ts.SyntaxKind.QuestionDotToken;

    let asyncWasExprPos = false;

    if (!isPropertyAccess && token === ts.SyntaxKind.AsyncKeyword) {
      asyncWasExprPos = isMarkupExpressionPosition(
        stack,
        parenStack.length,
        bracketDepth,
        prevToken,
        prevPrevToken,
        prevColonWasTernary,
        true
      );
    } else if (
      !isPropertyAccess &&
      (token === ts.SyntaxKind.ClassKeyword ||
        token === ts.SyntaxKind.FunctionKeyword) &&
      currentFrame !== undefined
    ) {
      const isExpr =
        token === ts.SyntaxKind.FunctionKeyword &&
        prevToken === ts.SyntaxKind.AsyncKeyword
          ? prevAsyncWasExprPos
          : isMarkupExpressionPosition(
              stack,
              parenStack.length,
              bracketDepth,
              prevToken,
              prevPrevToken,
              prevColonWasTernary,
              true
            );
      currentFrame.pendingHeaders.push({
        kind: isExpr ? "expr-block" : "block",
        parenDepth: parenStack.length,
        bracketDepth,
        angleDepth: 0,
      });
    }

    if (
      token === ts.SyntaxKind.ColonToken &&
      !colonWasTernary &&
      prevToken === ts.SyntaxKind.CloseParenToken &&
      currentFrame !== undefined
    ) {
      currentFrame.inReturnType = true;
      currentFrame.returnTypeParenBase = parenStack.length;
      currentFrame.returnTypeBracketBase = bracketDepth;
    }

    const activeHeader = currentFrame?.pendingHeaders.at(-1);

    if (
      activeHeader !== undefined &&
      parenStack.length === activeHeader.parenDepth &&
      bracketDepth === activeHeader.bracketDepth
    ) {
      if (token === ts.SyntaxKind.LessThanToken) {
        activeHeader.angleDepth += 1;
      } else if (
        token === ts.SyntaxKind.GreaterThanToken &&
        activeHeader.angleDepth > 0
      ) {
        activeHeader.angleDepth -= 1;
      } else if (
        token === ts.SyntaxKind.GreaterThanGreaterThanToken &&
        activeHeader.angleDepth > 0
      ) {
        activeHeader.angleDepth = Math.max(0, activeHeader.angleDepth - 2);
      } else if (
        token === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken &&
        activeHeader.angleDepth > 0
      ) {
        activeHeader.angleDepth = Math.max(0, activeHeader.angleDepth - 3);
      } else if (token === ts.SyntaxKind.SemicolonToken) {
        currentFrame?.pendingHeaders.pop();
      }
    }

    if (
      currentFrame !== undefined &&
      currentFrame.inReturnType &&
      (token === ts.SyntaxKind.SemicolonToken ||
        token === ts.SyntaxKind.EqualsToken) &&
      parenStack.length === currentFrame.returnTypeParenBase &&
      bracketDepth === currentFrame.returnTypeBracketBase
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

      if (
        currentFrame !== undefined &&
        currentFrame.inReturnType &&
        parenStack.length < currentFrame.returnTypeParenBase
      ) {
        currentFrame.inReturnType = false;
      }
    } else if (!isPropertyAccess && controlFlowParenKeywords.has(token)) {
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

      if (
        currentFrame !== undefined &&
        currentFrame.inReturnType &&
        bracketDepth < currentFrame.returnTypeBracketBase
      ) {
        currentFrame.inReturnType = false;
      }
    }

    let closedBlockBrace = false;

    if (token === ts.SyntaxKind.OpenBraceToken) {
      stack.push({
        kind: classifyMarkupOpenBrace(
          stack,
          parenStack.length,
          bracketDepth,
          prevToken,
          prevPrevToken,
          prevColonWasTernary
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

          if (stack.length === 0) {
            return open + scanner.getTextPos();
          }
        }
      } else {
        const popped = stack.pop();
        closedBlockBrace = popped?.kind === "block";

        if (stack.length === 0) {
          return open + scanner.getTextPos();
        }
      }
    }

    prevPrevToken = prevToken;
    prevToken = token;
    prevClosedControlFlowParen = closedControlFlowParen;
    prevClosedBlockBrace = closedBlockBrace;
    prevColonWasTernary = colonWasTernary;
    prevAsyncWasExprPos = asyncWasExprPos;
  }
};

const skipJsBraces = (content: string, open: number): number => {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    content.slice(open)
  );

  return scanBalancedMarkupJs(content, open, [], ts.SyntaxKind.Unknown, scanner);
};

const skipJsTemplateLiteral = (content: string, open: number): number => {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    content.slice(open)
  );

  const first = scanner.scan();

  if (first === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
    return open + scanner.getTextPos();
  }

  if (first !== ts.SyntaxKind.TemplateHead) {
    return content.length;
  }

  return scanBalancedMarkupJs(content, open, ["template"], first, scanner);
};

const extractRcdataMarkupExpressions = (
  content: string,
  from: number,
  lowerTag: string,
  blocks: MarkupScriptBlock[]
): number => {
  const closePattern = new RegExp(`</${lowerTag}\\b[^>]*>`, "iu");
  let cursor = from;

  while (cursor < content.length) {
    const closeMatch = closePattern.exec(content.slice(cursor));
    const closeAt = closeMatch === null ? content.length : cursor + closeMatch.index;
    const nextBrace = content.indexOf("{", cursor);

    if (nextBrace !== -1 && nextBrace < closeAt) {
      const end = skipJsBraces(content, nextBrace);
      blocks.push({
        code: wrapMarkupExpressionBlock(content.slice(nextBrace, end)),
        start: nextBrace,
        virtualExt: ".tsx",
      });
      cursor = end;
      continue;
    }

    return closeMatch === null ? content.length : closeAt + closeMatch[0].length;
  }

  return content.length;
};

const readMarkupTagEnd = (
  content: string,
  from: number,
  blocks: MarkupScriptBlock[]
): { readonly end: number; readonly selfClosing: boolean } => {
  let index = from;

  while (index < content.length) {
    const ch = content[index];

    if (ch === ">") {
      return { end: index + 1, selfClosing: false };
    }

    if (content.startsWith("/>", index)) {
      return { end: index + 2, selfClosing: true };
    }

    if (ch === "{") {
      const end = skipJsBraces(content, index);
      blocks.push({
        code: wrapMarkupExpressionBlock(content.slice(index, end)),
        start: index,
        virtualExt: ".tsx",
      });
      index = end;
      continue;
    }

    if (ch === "`") {
      const end = skipJsTemplateLiteral(content, index);
      blocks.push({
        code: `(${content.slice(index, end)})`,
        start: index,
        virtualExt: ".tsx",
      });
      index = end;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const close = content.indexOf(ch, index + 1);
      index = close === -1 ? content.length : close + 1;
      continue;
    }

    index += 1;
  }

  return { end: content.length, selfClosing: false };
};

const extractMarkupScriptBlocks = (
  file: string,
  content: string
): readonly MarkupScriptBlock[] => {
  const blocks: MarkupScriptBlock[] = [];
  const isAstro = /\.astro$/u.test(file);
  const frontmatter = isAstro
    ? /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)
    : null;

  if (frontmatter !== null) {
    blocks.push({
      code: frontmatter[1] ?? "",
      start: content.indexOf("\n") + 1,
      virtualExt: ".ts",
    });
  }

  let index = frontmatter === null ? 0 : frontmatter[0].length;
  let sawMarkupTag = frontmatter !== null;

  while (index < content.length) {
    const nextTag = content.indexOf("<", index);
    const nextBrace = content.indexOf("{", index);

    if (nextTag === -1 && nextBrace === -1) {
      break;
    }

    if (nextBrace !== -1 && (nextTag === -1 || nextBrace < nextTag)) {
      const end = skipJsBraces(content, nextBrace);
      blocks.push({
        code: wrapMarkupExpressionBlock(content.slice(nextBrace, end)),
        start: nextBrace,
        virtualExt: ".tsx",
      });
      index = end;
      continue;
    }

    const open = nextTag;

    if (content.startsWith("<!--", open)) {
      sawMarkupTag = true;
      const close = content.indexOf("-->", open + 4);
      index = close === -1 ? content.length : close + 3;
      continue;
    }

    markupTagNamePattern.lastIndex = open;
    const tagName = markupTagNamePattern.exec(content)?.[1];

    if (tagName === undefined) {
      index = open + 1;
      continue;
    }

    sawMarkupTag = true;
    const tag = readMarkupTagEnd(content, markupTagNamePattern.lastIndex, blocks);
    index = tag.end;
    const lowerTag = tagName.toLowerCase();

    if (tag.selfClosing || !markupRawTextTags.has(lowerTag)) {
      continue;
    }

    if (markupRcdataExpressionTags.has(lowerTag)) {
      index = extractRcdataMarkupExpressions(content, index, lowerTag, blocks);
      continue;
    }

    const closePattern = new RegExp(`</${lowerTag}\\b[^>]*>`, "iu");
    const closeMatch = closePattern.exec(content.slice(index));
    const bodyEnd =
      closeMatch === null ? content.length : index + closeMatch.index;

    if (lowerTag === "script") {
      blocks.push({
        code: content.slice(index, bodyEnd),
        start: index,
        virtualExt: ".ts",
      });
    }

    index = closeMatch === null ? content.length : bodyEnd + closeMatch[0].length;
  }

  if (!sawMarkupTag && blocks.length === 0) {
    return [{ code: content, start: 0, virtualExt: ".ts" }];
  }

  return blocks;
};

const scanMarkupComments = (
  file: string,
  source: string
): readonly SourceComment[] => {
  const comments: SourceComment[] = [];

  for (const block of extractMarkupScriptBlocks(file, source)) {
    const lineOffset = source.slice(0, block.start).split("\n").length - 1;
    comments.push(
      ...scanTsComments(`${file}${block.virtualExt}`, block.code, lineOffset)
    );
  }

  return comments;
};

const scanSourceComments = (
  file: string,
  source: string
): readonly SourceComment[] =>
  tsSourceFile.test(file)
    ? scanTsComments(file, source)
    : scanMarkupComments(file, source);

const effectLooseness = new Map([
  ["error", 0],
  ["warning", 1],
  ["message", 2],
  ["suggestion", 3],
  ["off", 4],
]);

const failingEffectSeverity = 1;

const tsScope = new Map([
  ["expect-error", 0],
  ["ignore", 1],
  ["nocheck", 2],
]);

const allRules = "*";

const suppressed = 4;

const directiveRules = (head: string) => {
  const lint =
    /^(?:oxlint|eslint)-disable(?<suffix>-next-line|-line)?\s*(?<rules>.*)$/u.exec(
      head
    )?.groups;

  if (lint !== undefined) {
    const names = (lint.rules ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "");

    return {
      family: "lint" as const,
      rules: new Map(
        (names.length === 0 ? [allRules] : names).map((name) => [
          name,
          suppressed,
        ])
      ),
      scope: lint.suffix === undefined ? 1 : 0,
    };
  }

  const effect =
    /^@effect-diagnostics(?<suffix>-next-line)?\s*(?<rules>.*)$/u.exec(
      head
    )?.groups;

  if (effect !== undefined) {
    const rules = new Map<string, number>();

    for (const entry of (effect.rules ?? "").split(/[\s,]+/u)) {
      const [name, severity] = entry.split(":");
      const looseness = effectLooseness.get(severity ?? "");

      if (
        name !== undefined &&
        name !== "" &&
        looseness !== undefined &&
        looseness > failingEffectSeverity
      ) {
        rules.set(name, looseness);
      }
    }

    return {
      family: "effect" as const,
      rules,
      scope: effect.suffix === undefined ? 1 : 0,
    };
  }

  const ts = /^@ts-(?<kind>expect-error|ignore|nocheck)\b/u.exec(head)?.groups;

  return {
    family: "ts" as const,
    rules: new Map([[allRules, suppressed]]),
    scope: tsScope.get(ts?.kind ?? "") ?? 0,
  };
};

const directiveSignature = (
  family: Directive["family"],
  scope: number,
  rules: ReadonlyMap<string, number>
): string =>
  [
    family,
    scope,
    ...[...rules].map(([name, looseness]) => `${name}=${looseness}`).toSorted(),
  ].join("|");

interface GoScanState {
  readonly inRawString: boolean;
  readonly inBlockComment: boolean;
}

const initialGoScanState: GoScanState = {
  inRawString: false,
  inBlockComment: false,
};

const scanGoLine = (
  text: string,
  state: GoScanState
): { readonly comment: string | undefined; readonly state: GoScanState } => {
  let pos = 0;
  let raw = state.inRawString;
  let block = state.inBlockComment;

  while (pos < text.length) {
    const ch = text[pos];

    if (block) {
      if (ch === "*" && text[pos + 1] === "/") {
        block = false;
        pos += 2;
        continue;
      }

      pos += 1;
      continue;
    }

    if (raw) {
      if (ch === "`") {
        raw = false;
      }

      pos += 1;
      continue;
    }

    if (ch === "`") {
      raw = true;
      pos += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      pos += 1;

      while (pos < text.length) {
        if (text[pos] === "\\") {
          pos += 2;
          continue;
        }

        if (text[pos] === quote) {
          pos += 1;
          break;
        }

        pos += 1;
      }

      continue;
    }

    if (ch === "/" && text[pos + 1] === "*") {
      block = true;
      pos += 2;
      continue;
    }

    if (ch === "/" && text[pos + 1] === "/") {
      let start = pos + 2;

      while (text[start] === "/") {
        start += 1;
      }

      return {
        comment: text.slice(start).trimStart().trimEnd(),
        state: initialGoScanState,
      };
    }

    pos += 1;
  }

  return { comment: undefined, state: { inRawString: raw, inBlockComment: block } };
};

const goScanStatesByLine = (source: string): ReadonlyMap<number, GoScanState> => {
  const states = new Map<number, GoScanState>();
  let state = initialGoScanState;
  const lines = source.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    states.set(index + 1, state);
    state = scanGoLine(lines[index] ?? "", state).state;
  }

  return states;
};

const toGoDirective = (line: DiffLine, state: GoScanState): Directive | undefined => {
  const { comment } = scanGoLine(line.text, state);

  if (comment === undefined || !/^nolint(?=$|[:\s/])/u.test(comment)) {
    return undefined;
  }

  const parsed = goDirectivePattern.exec(comment)?.groups;

  if (parsed === undefined) {
    return undefined;
  }

  const rawNames = (parsed.rules ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

  const names =
    rawNames.length === 0 || rawNames.some((name) => name.toLowerCase() === "all")
      ? [allRules]
      : rawNames;

  const rules = new Map(names.map((name) => [name, suppressed]));
  const shown = rawNames.length === 0 ? "nolint" : `nolint:${rawNames.join(",")}`;
  const reason = (parsed.reason ?? parsed.trailing ?? "").trim();

  return {
    ...line,
    family: "go",
    reason,
    rules,
    scope: 0,
    shown,
    signature: directiveSignature("go", 0, rules),
  };
};

const toShellCheckDirective = (line: DiffLine): Directive | undefined => {
  for (const match of line.text.matchAll(shellCommentMarker)) {
    if (insideString(line.text.slice(0, match.index))) {
      continue;
    }

    const body = line.text.slice(match.index + 1).trimStart().trimEnd();

    if (!/^shellcheck\b/u.test(body)) {
      continue;
    }

    const split = /\s(?:--|#)(?:\s+|$)/u.exec(body);
    const head = (split === null ? body : body.slice(0, split.index)).trim();
    const reason = split === null ? "" : body.slice(split.index + split[0].length).trim();
    const rules = new Map<string, number>();

    for (const disableMatch of head.matchAll(/\bdisable=(?<codes>[^\s#]+)/gu)) {
      const codes = (disableMatch.groups?.codes ?? "")
        .split(",")
        .map((code) => code.trim())
        .filter((code) => code !== "");

      for (const code of codes) {
        rules.set(code.toLowerCase() === "all" ? allRules : code, suppressed);
      }
    }

    if (rules.size === 0) {
      continue;
    }

    return {
      ...line,
      family: "shellcheck",
      reason,
      rules,
      scope: 0,
      shown: head,
      signature: directiveSignature("shellcheck", 0, rules),
    };
  }

  return undefined;
};

const isExtensionlessFile = (file: string): boolean => !path.posix.basename(file).includes(".");

const detectShellScriptFiles = (
  diff: ParsedDiff,
  heads: ReadonlyMap<string, string>
): ReadonlySet<string> => {
  const shellFiles = new Set<string>();

  for (const line of [...diff.added, ...diff.removed]) {
    if (shellFile.test(line.file)) {
      shellFiles.add(line.file);
      continue;
    }

    if (!isExtensionlessFile(line.file) || shellFiles.has(line.file)) {
      continue;
    }

    if (line.line === 1 && shellShebang.test(line.text)) {
      shellFiles.add(line.file);
      continue;
    }

    const head = heads.get(line.file);

    if (head !== undefined) {
      const firstLine = head.split("\n", 1)[0] ?? "";

      if (shellShebang.test(firstLine)) {
        shellFiles.add(line.file);
      }
    }
  }

  for (const file of diff.renamedFrom.keys()) {
    if (shellFile.test(file)) {
      shellFiles.add(file);
      continue;
    }

    if (!isExtensionlessFile(file) || shellFiles.has(file)) {
      continue;
    }

    const head = heads.get(file);

    if (head !== undefined && shellShebang.test(head.split("\n", 1)[0] ?? "")) {
      shellFiles.add(file);
    }
  }

  return shellFiles;
};

const isCheckedShellFile = (
  file: string,
  shellFiles: ReadonlySet<string>
): boolean => !isTigerVendoredFile(file) && (shellFile.test(file) || shellFiles.has(file));

const parseSourceDirective = (
  file: string,
  line: number,
  hunk: number,
  text: string,
  body: string
): Directive | undefined => {
  const split = /\s--(?:\s+|$)/u.exec(body);
  const head = (split === null ? body : body.slice(0, split.index)).trim();
  const reason =
    split === null ? "" : body.slice(split.index + split[0].length).trim();
  const { family, rules, scope } = directiveRules(head);

  if (rules.size === 0) {
    return undefined;
  }

  const signature = directiveSignature(family, scope, rules);

  return { file, hunk, line, text, family, reason, rules, scope, shown: head, signature };
};

interface MappedLineMeta {
  readonly line: number;
  readonly hunk: number;
  readonly text: string;
}

const directivesFromComment = (
  file: string,
  comment: SourceComment,
  mapLine: (sourceLine: number) => MappedLineMeta
): Directive[] => {
  if (comment.kind === "line") {
    const body = comment.text.replace(/^\/+\s*/u, "").trimEnd();

    if (!directiveBody.test(body)) {
      return [];
    }

    const meta = mapLine(comment.startLine);
    const parsed = parseSourceDirective(file, meta.line, meta.hunk, meta.text, body);

    return parsed === undefined ? [] : [parsed];
  }

  const inner = comment.text.replace(/^\/\*+/u, "").replace(/\*+\/$/u, "");
  const rawLines = inner.split(/\r?\n/u);
  const results: Directive[] = [];
  let active: { readonly startOffset: number; readonly parts: string[] } | undefined;

  const flush = () => {
    if (active === undefined) {
      return;
    }

    const body = active.parts.join(" ").trim();
    const meta = mapLine(comment.startLine + active.startOffset);
    const parsed = parseSourceDirective(file, meta.line, meta.hunk, meta.text, body);

    if (parsed !== undefined) {
      results.push(parsed);
    }

    active = undefined;
  };

  for (let offset = 0; offset < rawLines.length; offset += 1) {
    const rawLine = rawLines[offset] ?? "";
    const cleaned =
      offset === 0
        ? rawLine.trim()
        : rawLine.replace(/^\s*(?:\*+\s*)?/u, "").trimEnd();

    if (cleaned === "") {
      continue;
    }

    if (directiveBody.test(cleaned)) {
      flush();
      active = { startOffset: offset, parts: [cleaned] };
    } else if (active !== undefined) {
      active.parts.push(cleaned);
    }
  }

  flush();

  return results;
};

const reconstructBaseSource = (
  headSource: string,
  added: readonly DiffLine[],
  removed: readonly DiffLine[]
): string => {
  const addedLineSet = new Set(added.map((line) => line.line));
  const baseLines = headSource
    .split("\n")
    .filter((_, index) => !addedLineSet.has(index + 1));

  for (const line of removed.toSorted((left, right) => left.line - right.line)) {
    baseLines.splice(line.line - 1, 0, line.text);
  }

  return baseLines.join("\n");
};

const mapUnchangedLines = (
  baseLineCount: number,
  headLineCount: number,
  removedLineSet: ReadonlySet<number>,
  addedLineSet: ReadonlySet<number>
): ReadonlyMap<number, number> => {
  const map = new Map<number, number>();
  let baseLine = 1;
  let headLine = 1;

  while (baseLine <= baseLineCount && headLine <= headLineCount) {
    if (removedLineSet.has(baseLine)) {
      baseLine += 1;
      continue;
    }

    if (addedLineSet.has(headLine)) {
      headLine += 1;
      continue;
    }

    map.set(baseLine, headLine);
    baseLine += 1;
    headLine += 1;
  }

  return map;
};

const extractSourceFileDirectives = (
  file: string,
  source: string,
  diffLines: readonly DiffLine[]
): Directive[] => {
  const sourceLines = source.split("\n");
  const diffByLine = new Map(diffLines.map((line) => [line.line, line]));
  const directives: Directive[] = [];

  for (const comment of scanSourceComments(file, source)) {
    let commentHunk = -1;

    for (let current = comment.startLine; current <= comment.endLine; current += 1) {
      const entry = diffByLine.get(current);

      if (entry !== undefined) {
        commentHunk = entry.hunk;
        break;
      }
    }

    directives.push(
      ...directivesFromComment(file, comment, (sourceLine) => ({
        line: sourceLine,
        hunk: diffByLine.get(sourceLine)?.hunk ?? commentHunk,
        text: sourceLines[sourceLine - 1] ?? "",
      }))
    );
  }

  return directives;
};

const extractDiffFragmentDirectives = (
  file: string,
  lines: readonly DiffLine[]
): Directive[] => {
  const directives: Directive[] = [];
  const chunks: DiffLine[][] = [];

  for (const line of lines) {
    const current = chunks.at(-1);
    const prev = current?.at(-1);

    if (
      current !== undefined &&
      prev !== undefined &&
      prev.hunk === line.hunk &&
      prev.line + 1 === line.line
    ) {
      current.push(line);
    } else {
      chunks.push([line]);
    }
  }

  for (const chunk of chunks) {
    const joined = chunk.map((line) => line.text).join("\n");

    for (const comment of scanSourceComments(file, joined)) {
      directives.push(
        ...directivesFromComment(file, comment, (offsetLine) => {
          const entry = chunk[offsetLine - 1] ?? chunk[0];

          return {
            line: entry?.line ?? offsetLine,
            hunk: entry?.hunk ?? -1,
            text: entry?.text ?? "",
          };
        })
      );
    }
  }

  return directives;
};

const extractNonJsDirectives = (
  lines: readonly DiffLine[],
  shellFiles: ReadonlySet<string>,
  goStatesByFile: ReadonlyMap<string, ReadonlyMap<number, GoScanState>>
): Directive[] => {
  const directives: Directive[] = [];
  let prevFile = "";
  let prevHunk = -1;
  let prevLine = -1;
  let diffState = initialGoScanState;

  for (const line of lines) {
    if (isTigerVendoredFile(line.file)) {
      continue;
    }

    if (goFile.test(line.file)) {
      const knownStates = goStatesByFile.get(line.file);

      if (knownStates !== undefined) {
        const found = toGoDirective(line, knownStates.get(line.line) ?? initialGoScanState);

        if (found !== undefined) {
          directives.push(found);
        }

        continue;
      }

      if (line.file !== prevFile || line.hunk !== prevHunk || line.line !== prevLine + 1) {
        diffState = initialGoScanState;
      }

      const found = toGoDirective(line, diffState);
      diffState = scanGoLine(line.text, diffState).state;
      prevFile = line.file;
      prevHunk = line.hunk;
      prevLine = line.line;

      if (found !== undefined) {
        directives.push(found);
      }

      continue;
    }

    if (shellFiles.has(line.file)) {
      const found = toShellCheckDirective(line);

      if (found !== undefined) {
        directives.push(found);
      }
    }
  }

  return directives;
};

const loosenessOf = (directive: Directive, rule: string) =>
  directive.rules.get(rule) ?? directive.rules.get(allRules) ?? -1;

const broadens = (after: Directive, before: Directive) =>
  after.scope > before.scope ||
  [...after.rules].some(
    ([rule, looseness]) => looseness > loosenessOf(before, rule)
  );

const takeFirst = <A>(
  pool: A[],
  ...predicates: ((item: A) => boolean)[]
): A | undefined => {
  for (const predicate of predicates) {
    const index = pool.findIndex(predicate);

    if (index !== -1) {
      return pool.splice(index, 1)[0];
    }
  }

  return undefined;
};

const specificityRank = (directive: Directive): number =>
  (directive.rules.has(allRules) ? 1000 : directive.rules.size) + directive.scope * 100;

const takeNarrowest = (
  pool: Directive[],
  predicate: (item: Directive) => boolean
): Directive | undefined => {
  let bestIndex = -1;
  let bestRank = Number.POSITIVE_INFINITY;

  for (let index = 0; index < pool.length; index += 1) {
    const candidate = pool[index];

    if (candidate === undefined || !predicate(candidate)) {
      continue;
    }

    const rank = specificityRank(candidate);

    if (rank < bestRank) {
      bestRank = rank;
      bestIndex = index;
    }
  }

  return bestIndex === -1 ? undefined : pool.splice(bestIndex, 1)[0];
};

const extractGoFileDirectives = (
  file: string,
  source: string,
  diffLines: readonly DiffLine[]
): Directive[] => {
  const diffByLine = new Map(diffLines.map((line) => [line.line, line]));
  const directives: Directive[] = [];
  let state = initialGoScanState;
  const lines = source.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const text = lines[index] ?? "";
    const entry = diffByLine.get(lineNumber) ?? {
      file,
      hunk: -1,
      line: lineNumber,
      text,
    };
    const found = toGoDirective(entry, state);

    if (found !== undefined) {
      directives.push(found);
    }

    state = scanGoLine(text, state).state;
  }

  return directives;
};

const extractShellFileDirectives = (
  file: string,
  source: string,
  diffLines: readonly DiffLine[]
): Directive[] => {
  const diffByLine = new Map(diffLines.map((line) => [line.line, line]));
  const directives: Directive[] = [];
  const lines = source.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const text = lines[index] ?? "";
    const entry = diffByLine.get(lineNumber) ?? {
      file,
      hunk: -1,
      line: lineNumber,
      text,
    };
    const found = toShellCheckDirective(entry);

    if (found !== undefined) {
      directives.push(found);
    }
  }

  return directives;
};

const diffFullFileDirectives = (
  file: string,
  headSource: string,
  fileAdded: readonly DiffLine[],
  fileRemoved: readonly DiffLine[],
  treatAsNew: boolean,
  extract: (file: string, source: string, diffLines: readonly DiffLine[]) => Directive[],
  removed: Directive[],
  added: Directive[]
): void => {
  const baseSource = treatAsNew
    ? ""
    : reconstructBaseSource(headSource, fileAdded, fileRemoved);

  const baseDirectives =
    baseSource === "" ? [] : extract(file, baseSource, fileRemoved);
  const headDirectives = extract(file, headSource, fileAdded);

  const unchangedMap = mapUnchangedLines(
    baseSource === "" ? 0 : baseSource.split("\n").length,
    headSource.split("\n").length,
    new Set(fileRemoved.map((line) => line.line)),
    new Set(fileAdded.map((line) => line.line))
  );

  const remainingBase = [...baseDirectives];
  const remainingHead: Directive[] = [];

  for (const headDir of headDirectives) {
    const unchangedIndex = remainingBase.findIndex(
      (baseDir) =>
        baseDir.signature === headDir.signature &&
        unchangedMap.get(baseDir.line) === headDir.line
    );

    if (unchangedIndex !== -1) {
      remainingBase.splice(unchangedIndex, 1);
    } else {
      remainingHead.push(headDir);
    }
  }

  removed.push(...remainingBase);
  added.push(...remainingHead);
};

const directiveFindings = (
  diff: ParsedDiff,
  heads: ReadonlyMap<string, string>
): Suppression[] => {
  const shellFiles = detectShellScriptFiles(diff, heads);
  const headGoStates = new Map<string, ReadonlyMap<number, GoScanState>>();

  for (const [file, source] of heads) {
    if (goFile.test(file)) {
      headGoStates.set(file, goScanStatesByLine(source));
    }
  }

  const removed: Directive[] = [];
  const added: Directive[] = [];

  const touchedFiles = [
    ...new Set([
      ...diff.added.map((line) => line.file),
      ...diff.removed.map((line) => line.file),
      ...diff.renamedFrom.keys(),
    ]),
  ];

  for (const file of touchedFiles) {
    const fileAdded = diff.added.filter((line) => line.file === file);
    const fileRemoved = diff.removed.filter((line) => line.file === file);
    const previousPath = diff.renamedFrom.get(file);
    const headSource = heads.get(file);

    if (isCheckedSourceFile(file)) {
      const enteredSourceScope =
        previousPath !== undefined && !isCheckedSourceFile(previousPath);

      if (headSource === undefined) {
        if (!enteredSourceScope) {
          removed.push(...extractDiffFragmentDirectives(file, fileRemoved));
        }

        added.push(...extractDiffFragmentDirectives(file, fileAdded));
      } else {
        diffFullFileDirectives(
          file,
          headSource,
          fileAdded,
          fileRemoved,
          diff.created.has(file) || enteredSourceScope,
          extractSourceFileDirectives,
          removed,
          added
        );
      }

      continue;
    }

    if (isCheckedGoFile(file)) {
      const enteredGoScope =
        previousPath !== undefined && !isCheckedGoFile(previousPath);

      if (headSource === undefined) {
        if (!enteredGoScope) {
          removed.push(...extractNonJsDirectives(fileRemoved, shellFiles, new Map()));
        }

        added.push(...extractNonJsDirectives(fileAdded, shellFiles, headGoStates));
      } else {
        diffFullFileDirectives(
          file,
          headSource,
          fileAdded,
          fileRemoved,
          diff.created.has(file) || enteredGoScope,
          extractGoFileDirectives,
          removed,
          added
        );
      }

      continue;
    }

    if (isCheckedShellFile(file, shellFiles)) {
      const baseFirstLine =
        headSource !== undefined
          ? reconstructBaseSource(headSource, fileAdded, fileRemoved).split("\n", 1)[0] ?? ""
          : "";
      const previousWasExtensionlessShell =
        previousPath !== undefined &&
        !isTigerVendoredFile(previousPath) &&
        isExtensionlessFile(previousPath) &&
        shellShebang.test(baseFirstLine);
      const enteredShellScope =
        previousPath !== undefined &&
        !isCheckedShellFile(previousPath, shellFiles) &&
        !previousWasExtensionlessShell;

      if (headSource === undefined) {
        if (!enteredShellScope) {
          removed.push(...extractNonJsDirectives(fileRemoved, shellFiles, new Map()));
        }

        added.push(...extractNonJsDirectives(fileAdded, shellFiles, headGoStates));
      } else {
        diffFullFileDirectives(
          file,
          headSource,
          fileAdded,
          fileRemoved,
          diff.created.has(file) || enteredShellScope,
          extractShellFileDirectives,
          removed,
          added
        );
      }
    }
  }

  const unmatchedAfterMoves: Directive[] = [];

  for (const directive of added) {
    const moved = takeFirst(
      removed,
      (old) =>
        old.signature === directive.signature && old.file === directive.file,
      (old) => old.signature === directive.signature
    );

    if (moved === undefined) {
      unmatchedAfterMoves.push(directive);
    }
  }

  const unmatchedAfterNarrowing: Directive[] = [];

  for (const directive of unmatchedAfterMoves) {
    const narrowed =
      takeNarrowest(
        removed,
        (old) =>
          old.file === directive.file &&
          old.hunk === directive.hunk &&
          old.family === directive.family &&
          !broadens(directive, old)
      ) ??
      takeNarrowest(
        removed,
        (old) =>
          old.file === directive.file &&
          old.family === directive.family &&
          !broadens(directive, old)
      );

    if (narrowed === undefined) {
      unmatchedAfterNarrowing.push(directive);
    }
  }

  const findings: Suppression[] = [];

  for (const directive of unmatchedAfterNarrowing) {
    const replaced = takeFirst(
      removed,
      (old) =>
        old.file === directive.file &&
        directive.hunk > 0 &&
        old.hunk === directive.hunk &&
        old.family === directive.family
    );

    findings.push({
      directive: directive.shown,
      file: directive.file,
      kind: replaced === undefined ? "added" : "broadened",
      line: directive.line,
      reason: directive.reason,
    });
  }

  return findings;
};

const oxlintConfig =
  /(?:^|\/)(?:oxlint\.config\.[cm]?[jt]s|\.oxlintrc\.json)$/u;

const tsConfig = /(?:^|\/)tsconfig[^/]*\.json$/u;

const tigerConfig = /^tools\/oxlint\/tiger\/config\.ts$/u;

const currentTigerConfig = "tools/oxlint/tiger/config.ts";

const legacyTigerConfig = "tools/oxlint/ratstack/config.ts";

const legacyRulePrefixes: readonly (readonly [string, string])[] = [
  ["rat-stack-boundaries/", "tiger-boundaries/"],
  ["rat-stack-debt/", "tiger-debt/"],
  ["rat-stack-local/", "tiger-local/"],
  ["rat-stack-patterns/", "tiger-patterns/"],
];

const canonicalRuleKey = (key: string): string => {
  for (const [legacy, current] of legacyRulePrefixes) {
    if (key.startsWith(legacy)) {
      return `${current}${key.slice(legacy.length)}`;
    }
  }

  return key;
};

const legacyListKeys = new Map<string, string>([
  ["ratstackVendoredIgnorePatterns", "tigerVendoredIgnorePatterns"],
  ["ratstackBrowserServerFiles", "tigerBrowserServerFiles"],
  ["ratstackFeatureFiles", "tigerFeatureFiles"],
  ["ratstackJsPlugins", "tigerJsPlugins"],
  ["ratstackRuntimeSourceFiles", "tigerRuntimeSourceFiles"],
  ["ratstackScopedRules", "tigerScopedRules"],
  ["ratstackScopedRuleFiles", "tigerScopedRuleFiles"],
]);

const canonicalListKey = (key: string): string => legacyListKeys.get(key) ?? key;

const canonicalListItem = (file: string, key: string, item: string): string => {
  if (oxlintConfig.test(file) && key === "jsPlugins" && item === "...ratstackJsPlugins") {
    return "...tigerJsPlugins";
  }

  if (!tigerConfig.test(file)) {
    return item;
  }

  return item
    .replaceAll("tools/oxlint/ratstack/", "tools/oxlint/tiger/")
    .replaceAll(/rat-stack-(boundaries|debt|local|patterns)\b/gu, "tiger-$1")
    .replaceAll(/\bratstack(BrowserServerFiles|FeatureFiles|RuntimeSourceFiles)\b/gu, "tiger$1");
};

const oxlintLooseness = new Map([
  ["0", 2],
  ["1", 1],
  ["2", 0],
  ["allow", 2],
  ["deny", 0],
  ["error", 0],
  ["off", 2],
  ["warn", 1],
]);

const looseWhenFalse = new Set([
  "alwaysStrict",
  "diagnostics",
  "exactOptionalPropertyTypes",
  "noFallthroughCasesInSwitch",
  "noImplicitAny",
  "noImplicitOverride",
  "noImplicitReturns",
  "noImplicitThis",
  "noPropertyAccessFromIndexSignature",
  "noUncheckedIndexedAccess",
  "noUncheckedSideEffectImports",
  "noUnusedLocals",
  "noUnusedParameters",
  "strict",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictFunctionTypes",
  "strictNullChecks",
  "strictPropertyInitialization",
  "useUnknownInCatchVariables",
]);

const looseWhenTrue = new Set([
  "allowUnreachableCode",
  "allowUnusedLabels",
  "ignoreEffectErrorsInTscExitCode",
  "ignoreEffectWarningsInTscExitCode",
  "skipLibCheck",
]);

const booleanLooseness = (
  key: string,
  value: string
): { readonly looseness: number; readonly newlyLoose: boolean } | undefined => {
  if (value !== "true" && value !== "false") {
    return undefined;
  }

  if (looseWhenTrue.has(key)) {
    const loose = value === "true";

    return { looseness: loose ? 1 : 0, newlyLoose: loose };
  }

  if (looseWhenFalse.has(key)) {
    const loose = value === "false";

    return { looseness: loose ? 1 : 0, newlyLoose: loose };
  }

  return undefined;
};

const toConfigEntry = (line: DiffLine, key: string, value: string): ConfigEntry | undefined => {
  const shown = `${key}: ${value}`;

  if (oxlintConfig.test(line.file) || tigerConfig.test(line.file)) {
    const looseness = oxlintLooseness.get(value);

    return looseness === undefined
      ? undefined
      : { ...line, key, looseness, newlyLoose: looseness === 2, shown };
  }

  if (!tsConfig.test(line.file)) {
    return undefined;
  }

  const severity = effectLooseness.get(value);

  if (severity !== undefined) {
    return {
      ...line,
      key,
      looseness: severity,
      newlyLoose: severity > failingEffectSeverity,
      shown,
    };
  }

  const flag = booleanLooseness(key, value);

  return flag === undefined ? undefined : { ...line, ...flag, key, shown };
};

const configFindings = (added: ConfigEntry[], removed: ConfigEntry[]): Suppression[] => {
  const findings: Suppression[] = [];

  for (const entry of added) {
    const entryKey = canonicalRuleKey(entry.key);
    const before = takeFirst(
      removed,
      (old) =>
        old.file === entry.file &&
        canonicalRuleKey(old.key) === entryKey &&
        old.hunk === entry.hunk,
      (old) => old.file === entry.file && canonicalRuleKey(old.key) === entryKey
    );

    if (
      before === undefined
        ? entry.newlyLoose
        : entry.looseness > before.looseness
    ) {
      findings.push({
        directive:
          before === undefined
            ? entry.shown
            : `${before.shown} → ${entry.shown.slice(entry.key.length + 2)}`,
        file: entry.file,
        kind: before === undefined ? "added" : "broadened",
        line: entry.line,
        reason: "",
      });
    }
  }

  for (const entry of removed) {
    if (entry.looseness === 0) {
      findings.push({
        directive: `${entry.shown} → removed`,
        file: entry.file,
        kind: "broadened",
        line: entry.line,
        reason: "",
      });
    }
  }

  return findings;
};

const listKeys = new Map([
  ["ignorePatterns", oxlintConfig],
  ["allowedDuplicatedPackages", tsConfig],
  ["allowedExperimentalApis", tsConfig],
  ["allowedUnstableApis", tsConfig],
  ["exclude", tsConfig],
  ["tigerVendoredIgnorePatterns", tigerConfig],
]);

const vendoredIgnoreImport =
  /^\s*import\s*\{(?<names>[^}]*)\}\s*from\s*["']\.\/tools\/oxlint\/tiger\/config\.ts["']/gmu;

const vendoredIgnoreShadow =
  /\b(?:const|let|var|function|class)\s+tigerVendoredIgnorePatterns\b/u;

const isVendoredIgnoreSpread = (
  file: string,
  key: string | undefined,
  item: string,
  source: string
): boolean => {
  if (
    file !== "oxlint.config.ts" ||
    key !== "ignorePatterns" ||
    item !== "...tigerVendoredIgnorePatterns"
  ) {
    return false;
  }

  const stripped = withoutComments(source);

  if (vendoredIgnoreShadow.test(stripped)) {
    return false;
  }

  for (const match of stripped.matchAll(vendoredIgnoreImport)) {
    const names = match.groups?.names ?? "";

    if (names.split(",").some((name) => name.trim() === "tigerVendoredIgnorePatterns")) {
      return true;
    }
  }

  return false;
};

const isFirstVendoredIgnore = (
  diff: ParsedDiff,
  file: string,
  key: string | undefined,
  item: string
): boolean =>
  key === "tigerVendoredIgnorePatterns" &&
  diff.created.has(file) &&
  /^["'`]tools\/oxlint\/tiger\/[^"'`/]+["'`]$/u.test(item);

type TsConfigPluginsState = "absent" | "has-effect" | "without-effect";

interface TsConfigEffectPluginState {
  readonly extendsRoot: boolean;
  readonly plugins: TsConfigPluginsState;
  readonly pluginsLine: number | undefined;
}

const extendsRootTsConfig = (file: string, target: string): boolean => {
  if (file === "tsconfig.json" || !target.startsWith(".")) {
    return false;
  }

  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));

  return resolved === "tsconfig.json" || resolved === "tsconfig";
};

const decodedPropertyName = (
  name: ts.PropertyName | ts.BindingName,
  tree: ts.SourceFile
): string => {
  if (
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) ||
    ts.isIdentifier(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }

  if (ts.isComputedPropertyName(name)) {
    const expr = name.expression;

    if (
      ts.isStringLiteral(expr) ||
      ts.isNoSubstitutionTemplateLiteral(expr) ||
      ts.isNumericLiteral(expr)
    ) {
      return expr.text;
    }
  }

  return name.getText(tree).replaceAll(/^["']|["']$/gu, "");
};

const inspectTsConfigEffectPlugin = (
  file: string,
  source: string
): TsConfigEffectPluginState => {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSON);
  const lineOf = (node: ts.Node) =>
    tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
  let extendsRoot = false;
  let plugins: TsConfigPluginsState = "absent";
  let pluginsLine: number | undefined;

  const rootStatement = tree.statements[0];

  if (
    rootStatement !== undefined &&
    ts.isExpressionStatement(rootStatement) &&
    ts.isObjectLiteralExpression(rootStatement.expression)
  ) {
    for (const prop of rootStatement.expression.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        decodedPropertyName(prop.name, tree) === "extends"
      ) {
        if (ts.isStringLiteral(prop.initializer)) {
          extendsRoot = extendsRootTsConfig(file, prop.initializer.text);
        } else if (ts.isArrayLiteralExpression(prop.initializer)) {
          extendsRoot = prop.initializer.elements.some(
            (element) =>
              ts.isStringLiteral(element) && extendsRootTsConfig(file, element.text)
          );
        }
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (plugins !== "absent") return;

    if (
      ts.isPropertyAssignment(node) &&
      decodedPropertyName(node.name, tree) === "plugins"
    ) {
      pluginsLine = lineOf(node);

      if (ts.isArrayLiteralExpression(node.initializer)) {
        for (const element of node.initializer.elements) {
          if (!ts.isObjectLiteralExpression(element)) continue;

          for (const prop of element.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              decodedPropertyName(prop.name, tree) === "name" &&
              ts.isStringLiteral(prop.initializer) &&
              prop.initializer.text === "@effect/language-service"
            ) {
              plugins = "has-effect";
              return;
            }
          }
        }
      }

      plugins = "without-effect";
      return;
    }

    ts.forEachChild(node, visit);
  };

  visit(tree);

  return { extendsRoot, plugins, pluginsLine };
};

const hasEffectiveEffectPlugin = (state: TsConfigEffectPluginState): boolean =>
  state.plugins === "has-effect" || (state.plugins === "absent" && state.extendsRoot);

const scopeLists = new Set(["tigerBrowserServerFiles", "tigerFeatureFiles", "tigerJsPlugins", "tigerRuntimeSourceFiles", "tigerScopedRules", "tigerScopedRuleFiles"]);

const isRemovalOnlyList = (file: string, key: string) =>
  (tigerConfig.test(file) && scopeLists.has(key)) ||
  (oxlintConfig.test(file) && key === "jsPlugins");

function readConfig(file: string, source: string, changes: ReadonlyMap<number, DiffLine>) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
    file.endsWith(".json") ? ts.ScriptKind.JSON : ts.ScriptKind.TS);
  const entries: { key: string; item: string; canonicalItem: string; line: number }[] = [];
  const settings: ConfigEntry[] = [];

  const lineOf = (node: ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;

  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) {
      const key = decodedPropertyName(node.name, tree);
      const listKey = canonicalListKey(key);
      let value = node.initializer;

      while (value && (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value))) {
        value = value.expression;
      }

      if (value && (listKeys.get(listKey)?.test(file) || isRemovalOnlyList(file, listKey))) {
        const items = ts.isArrayLiteralExpression(value) ? value.elements
          : ts.isObjectLiteralExpression(value) && listKey === "tigerScopedRuleFiles" ? value.properties : [];

        for (const item of items) {
          const text = item.getText(tree);
          entries.push({ key: listKey, item: text, canonicalItem: canonicalListItem(file, listKey, text), line: lineOf(item) });
        }

        return;
      }

      if (value && ts.isPropertyAssignment(node)) {
        const first = ts.isArrayLiteralExpression(value) ? value.elements[0] : value;

        if (first && (ts.isLiteralExpression(first) || first.kind === ts.SyntaxKind.TrueKeyword || first.kind === ts.SyntaxKind.FalseKeyword)) {
          const change = changes.get(lineOf(first)) ?? changes.get(lineOf(node));
          const setting = change && toConfigEntry(change, key, ts.isLiteralExpression(first) ? first.text : first.getText(tree));

          if (setting) settings.push(setting);

          return;
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(tree);

  return { entries, settings };
}

function fragmentSettings(file: string, changes: ReadonlyMap<number, DiffLine>): ConfigEntry[] {
  const lines = [...changes.values()];
  const text = lines.map(line => line.text).join("\n");
  const source = /^\s*(?:["'][^"'\n]+["']|[\w@./\\-]+)\s*:/u.test(text) ? `{${text}}` : text;
  const input = source.trimStart().startsWith("{") && !file.endsWith(".json") ? `(${source})` : source;

  return readConfig(file, input, new Map(lines.map((line, index) => [index + 1, line]))).settings;
}

const configSuppressions = (
  diff: ParsedDiff,
  heads: ReadonlyMap<string, string>
): Suppression[] => {
  const findings: Suppression[] = [];

  const addedSettings: ConfigEntry[] = [];
  const removedSettings: ConfigEntry[] = [];

  for (const file of configFiles(diff)) {
    const source = heads.get(file);
    const added = new Map(diff.added.filter(line => line.file === file).map(line => [line.line, line]));
    const removed = new Map(diff.removed.filter(line => line.file === file).map(line => [line.line, line]));

    if (source === undefined) {
      addedSettings.push(...fragmentSettings(file, added));
      removedSettings.push(...fragmentSettings(file, removed));
      continue;
    }

    const renamedFromLegacy =
      file === currentTigerConfig &&
      diff.created.has(file) &&
      diff.deleted.has(legacyTigerConfig);

    const previousPath = diff.renamedFrom.get(file);
    const enteredConfigScope =
      previousPath !== undefined &&
      configKindOf(previousPath) !== configKindOf(file) &&
      !(file === currentTigerConfig && previousPath === legacyTigerConfig);

    const effectiveRemoved = renamedFromLegacy
      ? new Map(
          diff.removed
            .filter((line) => line.file === legacyTigerConfig)
            .map((line) => [line.line, { ...line, file }])
        )
      : enteredConfigScope
        ? new Map<number, DiffLine>()
        : removed;

    const effectiveAdded = enteredConfigScope
      ? new Map(
          source.split("\n").map((text, index) => [
            index + 1,
            { file, hunk: 1, line: index + 1, text },
          ] as const)
        )
      : added;

    let previousSource: string;

    if (renamedFromLegacy) {
      previousSource = [...effectiveRemoved.values()]
        .toSorted((left, right) => left.line - right.line)
        .map((line) => line.text)
        .join("\n");
    } else if (enteredConfigScope) {
      previousSource = "";
    } else {
      const previous = source.split("\n").filter((_, index) => !added.has(index + 1));

      for (const line of removed.values()) previous.splice(line.line - 1, 0, line.text);

      previousSource = previous.join("\n");
    }

    const before = readConfig(file, previousSource, effectiveRemoved);
    const after = readConfig(file, source, effectiveAdded);
    if (tsConfig.test(file)) {
      const beforeEffectPlugin = inspectTsConfigEffectPlugin(file, previousSource);
      const afterEffectPlugin = inspectTsConfigEffectPlugin(file, source);
      const strippedInheritedOnCreate =
        (diff.created.has(file) || enteredConfigScope) &&
        afterEffectPlugin.extendsRoot &&
        afterEffectPlugin.plugins === "without-effect";

      if (
        (hasEffectiveEffectPlugin(beforeEffectPlugin) &&
          !hasEffectiveEffectPlugin(afterEffectPlugin)) ||
        strippedInheritedOnCreate
      ) {
        findings.push({
          directive: "plugins -= @effect/language-service",
          file,
          kind: strippedInheritedOnCreate ? "added" : "broadened",
          line:
            afterEffectPlugin.pluginsLine ??
            [...removed.values()][0]?.line ??
            [...added.values()][0]?.line ??
            1,
          reason: "",
        });
      }
    }

    removedSettings.push(...before.settings);
    addedSettings.push(...after.settings);

    for (const { key, item, canonicalItem, line } of after.entries) {
      const moved = before.entries.findIndex(old => old.key === key && old.canonicalItem === canonicalItem);

      if (moved !== -1) {
        before.entries.splice(moved, 1);
        continue;
      }

      if (isRemovalOnlyList(file, key) || isVendoredIgnoreSpread(file, key, item, source) ||
          (!renamedFromLegacy && isFirstVendoredIgnore(diff, file, key, item))) continue;

      findings.push({ directive: `${key} += ${item}`, file, kind: "added", line, reason: "" });
    }

    for (const { key, item, line } of before.entries) {
      if (isRemovalOnlyList(file, key)) findings.push({ directive: `${key} -= ${item}`, file, kind: "broadened", line, reason: "" });
    }
  }

  return [...findings, ...configFindings(addedSettings, removedSettings)];
};

type ConfigKind = "oxlint-json" | "oxlint-ts" | "tiger" | "tsconfig";

const configKindOf = (file: string): ConfigKind | undefined => {
  if (tsConfig.test(file)) {
    return "tsconfig";
  }

  if (tigerConfig.test(file)) {
    return "tiger";
  }

  if (oxlintConfig.test(file)) {
    return file.endsWith(".json") ? "oxlint-json" : "oxlint-ts";
  }

  return undefined;
};

const isConfigFile = (file: string): boolean => configKindOf(file) !== undefined;

export const configFiles = (diff: ParsedDiff) =>
  [
    ...new Set([
      ...diff.added.map((line) => line.file),
      ...diff.removed.map((line) => line.file),
      ...diff.renamedFrom.keys(),
    ]),
  ].filter((file) => !diff.deleted.has(file) && isConfigFile(file));

const headFilesToLoad = (diff: ParsedDiff) =>
  [
    ...new Set([
      ...diff.added.map((line) => line.file),
      ...diff.removed.map((line) => line.file),
      ...diff.renamedFrom.keys(),
    ]),
  ].filter(
    (file) =>
      !diff.deleted.has(file) &&
      (isConfigFile(file) ||
        isCheckedSourceFile(file) ||
        goFile.test(file) ||
        shellFile.test(file) ||
        isExtensionlessFile(file))
  );

export const findSuppressions = (
  diff: string,
  heads: ReadonlyMap<string, string> = new Map()
): Suppression[] => {
  const parsed = parseDiff(diff);

  return [
    ...directiveFindings(parsed, heads),
    ...configSuppressions(parsed, heads),
  ].toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
};

const cell = (text: string) =>
  text.replaceAll("|", "\\|").replaceAll("\n", " ");

const code = (text: string) => `\`${cell(text.replaceAll("`", "'"))}\``;

export const renderSummary = (findings: readonly Suppression[], base: string) =>
  findings.length === 0
    ? `### Suppressions\n\nNo added or broadened diagnostic suppressions against ${code(base)}.\n`
    : [
        "### Suppressions",
        "",
        `This change adds or broadens ${findings.length} diagnostic suppression${findings.length === 1 ? "" : "s"} against ${code(base)}. AGENTS.md asks for owner sign-off when a change loosens the fence. This check fails when a change adds or broadens a suppression.`,
        "",
        "| File | Line | Directive | Kind | Reason |",
        "| --- | ---: | --- | --- | --- |",
        ...findings.map(
          (finding) =>
            `| ${code(finding.file)} | ${finding.line} | ${code(finding.directive)} | ${finding.kind} | ${finding.reason === "" ? "none" : cell(finding.reason)} |`
        ),
        "",
      ].join("\n");

class SuppressionCheckError extends Schema.TaggedError<
  SuppressionCheckError,
  { readonly brand: unique symbol }
>()("SuppressionCheckError", { base: Schema.String, reason: Schema.String }) {}

const argument = (name: string) => {
  const index = process.argv.indexOf(name);

  if (index === -1) {
    return { present: false as const, value: undefined };
  }

  return { present: true as const, value: process.argv[index + 1] };
};

const git = (args: readonly string[]) =>
  ChildProcess.make("git", ["--no-optional-locks", ...args]);

const unavailable = (detail: string) =>
  `### Suppressions\n\nThe suppression check did not run: ${detail}. This check fails when the comparison cannot run. Fix: fetch full history and pass \`--base <sha>\` to \`node tools/oxlint/tiger/check-suppressions.ts\`.\n`;

const runGit = Effect.fn("CheckSuppressions.git")(function* runGit(
  args: readonly string[]
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(git(args));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" }
      );

      return { exitCode, stderr: stderr.trim(), stdout };
    })
  );
});

interface CheckOutcome {
  readonly exitCode: 0 | 1 | 2;
  readonly report: string;
}

const checkSuppressions = Effect.fn("CheckSuppressions.run")(
  function* checkSuppressions(base: string, head: string) {
    const resolved: string[] = [];

    for (const ref of [base, head]) {
      if (ref === "" || ref.startsWith("-")) {
        return yield* new SuppressionCheckError({
          base,
          reason: `\`${ref}\` is not a valid commit reference`,
        });
      }

      const rev = yield* runGit([
        "rev-parse",
        "--verify",
        "--quiet",
        `${ref}^{commit}`,
      ]);

      if (rev.exitCode !== 0 || rev.stdout.trim() === "") {
        return yield* new SuppressionCheckError({
          base,
          reason: `\`${ref}\` is not a commit in this checkout`,
        });
      }

      resolved.push(rev.stdout.trim());
    }

    const [baseSha = base, headSha = head] = resolved;
    const contained = yield* runGit(["merge-base", "--is-ancestor", headSha, baseSha]);

    if (contained.exitCode === 0) {
      return yield* new SuppressionCheckError({
        base,
        reason: `the base \`${base}\` already contains the head \`${head}\`, so there is no change to compare`,
      });
    }

    const diffRun = yield* runGit([
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--find-renames",
      `${baseSha}...${headSha}`,
      "--",
    ]);

    if (diffRun.exitCode !== 0) {
      return yield* new SuppressionCheckError({
        base,
        reason:
          diffRun.stderr === ""
            ? `git diff failed with exit code ${diffRun.exitCode}`
            : diffRun.stderr,
      });
    }

    const diff = diffRun.stdout;
    const headEntries: (readonly [string, string])[] = [];

    for (const file of headFilesToLoad(parseDiff(diff))) {
      const shown = yield* runGit(["show", `${headSha}:${file}`]);

      if (shown.exitCode !== 0) {
        return yield* new SuppressionCheckError({
          base,
          reason:
            shown.stderr === ""
              ? `git show failed for \`${file}\` with exit code ${shown.exitCode}`
              : shown.stderr,
        });
      }

      headEntries.push([file, shown.stdout] as const);
    }

    const findings = findSuppressions(diff, new Map(headEntries));
    const exitCode: 0 | 1 = findings.length === 0 ? 0 : 1;

    return { exitCode, report: renderSummary(findings, base) } satisfies CheckOutcome;
  }
);

const main = Effect.gen(function* main() {
  const fs = yield* FileSystem.FileSystem;

  const baseArg = argument("--base");

  const headArg = argument("--head");

  const base = baseArg.present ? (baseArg.value ?? "") : "origin/main";

  const head = headArg.present ? (headArg.value ?? "") : "HEAD";

  const summaryPath = yield* Config.option(
    Config.String("GITHUB_STEP_SUMMARY")
  );

  const outcome: CheckOutcome = yield* (
    baseArg.present && baseArg.value === undefined
      ? Effect.fail(
          new SuppressionCheckError({
            base: "",
            reason: "missing value for `--base`",
          })
        )
      : headArg.present && headArg.value === undefined
        ? Effect.fail(
            new SuppressionCheckError({
              base,
              reason: "missing value for `--head`",
            })
          )
        : checkSuppressions(base, head)
  ).pipe(
    Effect.catchTag("SuppressionCheckError", (error) =>
      Effect.succeed<CheckOutcome>({
        exitCode: 2,
        report: unavailable(error.reason),
      })
    ),
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause);

      return Effect.succeed<CheckOutcome>({
        exitCode: 2,
        report: unavailable(
          error instanceof Error ? error.message : String(error)
        ),
      });
    })
  );

  process.stdout.write(outcome.report);

  if (Option.isSome(summaryPath)) {
    yield* fs
      .writeFileString(summaryPath.value, `\n${outcome.report}`, { flag: "a" })
      .pipe(Effect.ignore);
  }

  process.exitCode = outcome.exitCode;
}).pipe(Effect.provide(NodeServices.layer));

if (import.meta.main) {
  NodeRuntime.runMain(main);
}
