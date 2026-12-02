/**
 * Restricted inline Markdown for narration rows.
 *
 * Supports strong, emphasis, inline code, and strikethrough only. Text is
 * tokenized into DOM text nodes and explicit formatting elements; raw HTML,
 * links, images, headings, and block syntax remain literal text.
 */

const MAX_DEPTH = 4;
const MAX_ELEMENTS = 256;

interface Token {
  tag: "strong" | "em" | "code" | "del";
  openLength: number;
  content: string;
  nextIndex: number;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function isWordCharacter(value: string | undefined): boolean {
  return value !== undefined && /[\p{L}\p{N}]/u.test(value);
}

function delimiterAt(text: string, index: number, delimiter: string): boolean {
  return text.startsWith(delimiter, index) && !isEscaped(text, index);
}

function findClosing(text: string, delimiter: string, from: number, single: boolean): number {
  let index = from;
  while (index < text.length) {
    const found = text.indexOf(delimiter, index);
    if (found < 0) return -1;
    if (isEscaped(text, found)) {
      index = found + delimiter.length;
      continue;
    }
    if (single && text[found + 1] === delimiter) {
      index = found + 2;
      continue;
    }
    return found;
  }
  return -1;
}

function tokenAt(text: string, index: number): Token | undefined {
  if (text[index] === "`") {
    const closing = findClosing(text, "`", index + 1, true);
    if (closing <= index + 1) return undefined;
    return { tag: "code", openLength: 1, content: text.slice(index + 1, closing), nextIndex: closing + 1 };
  }
  if (delimiterAt(text, index, "~~")) {
    const closing = findClosing(text, "~~", index + 2, false);
    if (closing <= index + 2) return undefined;
    return { tag: "del", openLength: 2, content: text.slice(index + 2, closing), nextIndex: closing + 2 };
  }
  for (const [delimiter, tag] of [["**", "strong"], ["__", "strong"]] as const) {
    if (delimiterAt(text, index, delimiter)) {
      const closing = findClosing(text, delimiter, index + 2, false);
      if (closing <= index + 2) return undefined;
      return { tag, openLength: 2, content: text.slice(index + 2, closing), nextIndex: closing + 2 };
    }
  }
  for (const [delimiter, tag] of [["*", "em"], ["_", "em"]] as const) {
    if (!delimiterAt(text, index, delimiter)) continue;
    if (text[index + 1] === undefined || /\s/u.test(text[index + 1] ?? "")) continue;
    if (delimiter === "_" && isWordCharacter(text[index - 1])) continue;
    const closing = findClosing(text, delimiter, index + 1, true);
    if (closing <= index + 1) continue;
    if (/\s/u.test(text[closing - 1] ?? "")) continue;
    if (delimiter === "_" && isWordCharacter(text[closing + 1])) continue;
    return { tag, openLength: 1, content: text.slice(index + 1, closing), nextIndex: closing + 1 };
  }
  return undefined;
}

export function renderInlineMarkdown(target: HTMLElement, source: string): void {
  const budget = { remaining: MAX_ELEMENTS };
  const fragment = document.createDocumentFragment();
  appendParsed(fragment, source, 0, budget);
  target.replaceChildren(fragment);
}

function appendParsed(target: Node, text: string, depth: number, budget: { remaining: number }): void {
  if (depth > MAX_DEPTH || budget.remaining <= 0) {
    if (text !== "") target.appendChild(document.createTextNode(text));
    return;
  }
  let plain = "";
  const flush = (): void => {
    if (plain !== "") {
      target.appendChild(document.createTextNode(plain));
      plain = "";
    }
  };
  let index = 0;
  while (index < text.length) {
    const token = tokenAt(text, index);
    if (token === undefined) {
      plain += text[index];
      index += 1;
      continue;
    }
    if (budget.remaining <= 0) {
      plain += text.slice(index);
      break;
    }
    flush();
    const element = document.createElement(token.tag);
    budget.remaining -= 1;
    if (token.tag === "code") element.appendChild(document.createTextNode(token.content));
    else appendParsed(element, token.content, depth + 1, budget);
    target.appendChild(element);
    index = token.nextIndex;
  }
  flush();
}

/** Plain hover-title text with formatting markers removed. */
export function plainNarrationText(source: string): string {
  return source.replace(/[*_~`]/gu, "").replace(/\s+/gu, " ").trim();
}
