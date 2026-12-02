import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const window = new Window();
globalThis.window = window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Node = window.Node;

const { plainNarrationText, renderInlineMarkdown } = await import("../dist/browser/markdown.js");

function render(source) {
  const target = document.createElement("span");
  renderInlineMarkdown(target, source);
  return target;
}

test("renders supported inline formatting", () => {
  const target = render("**failed** *again* `exit 1` ~~stale~~");
  assert.equal(target.querySelector("strong")?.textContent, "failed");
  assert.equal(target.querySelector("em")?.textContent, "again");
  assert.equal(target.querySelector("code")?.textContent, "exit 1");
  assert.equal(target.querySelector("del")?.textContent, "stale");
});

test("supports nested emphasis and underscore forms", () => {
  const target = render("**bold _italic_** and __strong__");
  assert.equal(target.querySelector("strong em")?.textContent, "italic");
  assert.equal(target.querySelectorAll("strong")[1]?.textContent, "strong");
});

test("leaves links, images, raw HTML, and unsupported syntax literal", () => {
  const target = render("[link](https://example.test) ![img](x.png) <img src=x> **ok**");
  assert.equal(target.querySelector("a"), null);
  assert.equal(target.querySelector("img"), null);
  assert.equal(target.querySelector("script"), null);
  assert.match(target.textContent, /\[link\]\(https:\/\/example\.test\)/u);
  assert.match(target.textContent, /<img src=x>/u);
  assert.equal(target.querySelector("strong")?.textContent, "ok");
});

test("unmatched markers remain literal", () => {
  const target = render("**unclosed");
  assert.equal(target.querySelector("strong"), null);
  assert.equal(target.textContent, "**unclosed");
});

test("code spans do not recurse into formatting", () => {
  const target = render("`**literal**`");
  assert.equal(target.querySelector("code")?.textContent, "**literal**");
  assert.equal(target.querySelector("code strong"), null);
});

test("element budget bounds pathological formatting", () => {
  const target = render("**x** ".repeat(500));
  assert.ok(target.querySelectorAll("*").length <= 256, `saw ${String(target.querySelectorAll("*").length)} elements`);
});

test("plain title removes formatting markers", () => {
  assert.equal(plainNarrationText("**failed** `exit 1` ~~stale~~"), "failed exit 1 stale");
});
