/**
 * Restricted inline Markdown for narration rows.
 *
 * Supports strong, emphasis, inline code, and strikethrough only. Text is
 * tokenized into DOM text nodes and explicit formatting elements; raw HTML,
 * links, images, headings, and block syntax remain literal text.
 */
const MAX_DEPTH = 4;
const MAX_ELEMENTS = 256;
function isEscaped(text, index) {
    let backslashes = 0;
    for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor -= 1)
        backslashes += 1;
    return backslashes % 2 === 1;
}
function isWordCharacter(value) {
    return value !== undefined && /[\p{L}\p{N}]/u.test(value);
}
function delimiterAt(text, index, delimiter) {
    return text.startsWith(delimiter, index) && !isEscaped(text, index);
}
function findClosing(text, delimiter, from, single) {
    let index = from;
    while (index < text.length) {
        const found = text.indexOf(delimiter, index);
        if (found < 0)
            return -1;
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
function tokenAt(text, index) {
    if (text[index] === "`") {
        const closing = findClosing(text, "`", index + 1, true);
        if (closing <= index + 1)
            return undefined;
        return { tag: "code", openLength: 1, content: text.slice(index + 1, closing), nextIndex: closing + 1 };
    }
    if (delimiterAt(text, index, "~~")) {
        const closing = findClosing(text, "~~", index + 2, false);
        if (closing <= index + 2)
            return undefined;
        return { tag: "del", openLength: 2, content: text.slice(index + 2, closing), nextIndex: closing + 2 };
    }
    for (const [delimiter, tag] of [["**", "strong"], ["__", "strong"]]) {
        if (delimiterAt(text, index, delimiter)) {
            const closing = findClosing(text, delimiter, index + 2, false);
            if (closing <= index + 2)
                return undefined;
            return { tag, openLength: 2, content: text.slice(index + 2, closing), nextIndex: closing + 2 };
        }
    }
    for (const [delimiter, tag] of [["*", "em"], ["_", "em"]]) {
        if (!delimiterAt(text, index, delimiter))
            continue;
        if (text[index + 1] === undefined || /\s/u.test(text[index + 1] ?? ""))
            continue;
        if (delimiter === "_" && isWordCharacter(text[index - 1]))
            continue;
        const closing = findClosing(text, delimiter, index + 1, true);
        if (closing <= index + 1)
            continue;
        if (/\s/u.test(text[closing - 1] ?? ""))
            continue;
        if (delimiter === "_" && isWordCharacter(text[closing + 1]))
            continue;
        return { tag, openLength: 1, content: text.slice(index + 1, closing), nextIndex: closing + 1 };
    }
    return undefined;
}
export function renderInlineMarkdown(target, source) {
    const budget = { remaining: MAX_ELEMENTS };
    const fragment = document.createDocumentFragment();
    appendParsed(fragment, source, 0, budget);
    target.replaceChildren(fragment);
}
function appendParsed(target, text, depth, budget) {
    if (depth > MAX_DEPTH || budget.remaining <= 0) {
        if (text !== "")
            target.appendChild(document.createTextNode(text));
        return;
    }
    let plain = "";
    const flush = () => {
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
        if (token.tag === "code")
            element.appendChild(document.createTextNode(token.content));
        else
            appendParsed(element, token.content, depth + 1, budget);
        target.appendChild(element);
        index = token.nextIndex;
    }
    flush();
}
/** Plain hover-title text with formatting markers removed. */
export function plainNarrationText(source) {
    return source.replace(/[*_~`]/gu, "").replace(/\s+/gu, " ").trim();
}
