import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { applyEnhancementScript } from "../src/apply-script.ts";

class Input {
  checked = false;
  value = "";
}

function sourcePage(stored?: string, rendered?: string) {
  const other = new Input();
  const text = new Input();
  const standard = new Input();
  other.value = "other";
  other.checked = rendered !== undefined;
  text.value = rendered ?? "";
  standard.value = "discord";
  const radios = [standard, other];

  class Form extends EventTarget {
    dataset = { recoveryKey: "draft", recoveryRevision: "1", questionKey: "source" };
    hasAttribute() { return false; }
    append() {}
    querySelectorAll() { return radios; }
    querySelector(selector: string) {
      if (selector === "input[name=answer_other]") return text;

      if (selector.includes(":checked")) return radios.find(radio => radio.checked);

      return null;
    }
  }

  const form = new Form();
  const path = "/apply/q/18";
  const window = Object.assign(new EventTarget(), { location: { pathname: path, search: "" }, matchMedia: () => ({ matches: false }) });
  let saved = stored === undefined ? "" : JSON.stringify({ key: "draft", revision: "1", path, answers: { source: stored }, savedAt: Date.now() });

  runInNewContext(applyEnhancementScript, {
    HTMLFormElement: Form, HTMLInputElement: Input, HTMLTextAreaElement: Input, HTMLSelectElement: Input, HTMLElement: Input,
    window, URLSearchParams,
    document: { getElementById: () => form, createElement: () => ({ setAttribute() {} }) },
    sessionStorage: { getItem: () => saved, setItem(_key: string, value: string) { saved = value; } },
  });

  return { form, window, other, text, standard, saved: () => saved };
}

test("source recovery saves the Other text with its choice and drops it for a standard choice", () => {
  const page = sourcePage();
  page.other.checked = true;
  page.text.value = "friend: guild chat";
  page.form.dispatchEvent(new Event("input"));
  assert.match(page.saved(), /"source":"other:friend: guild chat"/u);
  page.other.checked = false;
  page.standard.checked = true;
  page.window.dispatchEvent(new Event("pagehide"));
  assert.match(page.saved(), /"source":"discord"/u);
});

test("editing a saved Other answer restores both fields and leaves the saved form unchanged", () => {
  const page = sourcePage("other:friend", "friend");
  assert.ok(page.other.checked);
  assert.equal(page.window.dispatchEvent(new Event("beforeunload", { cancelable: true })), true);

  const restored = sourcePage("other:friend: guild chat");
  assert.ok(restored.other.checked);
  assert.equal(restored.text.value, "friend: guild chat");
});

function recoveryPage() {
  class Element_ extends EventTarget {
    dataset = {};
    hidden = false;
    disabled = false;
    readOnly = false;
    name = "";
    value = "";
    textContent = "";
    children: Element_[] = [];
    classList = { contains: () => false };
    append(...nodes: Element_[]) { this.children.push(...nodes); }
    prepend(...nodes: Element_[]) { this.children.unshift(...nodes); }
    setAttribute() {}
    querySelector(_selector: string): Element_ | null { return null; }
    querySelectorAll(_selector: string): Element_[] { return []; }
  }

  class Textarea extends Element_ {}

  class Button extends Element_ {}

  const answer = new Textarea();
  answer.name = "answer";
  answer.value = "A valid current answer";
  const continueButton = new Button();
  const recovery = new Element_();
  const requested: Element_[] = [];

  class Form extends Element_ {
    override dataset = { recoveryKey: "new-draft", recoveryRevision: "1", questionKey: "why" };
    hasAttribute() { return true; }
    requestSubmit(submitter: Element_) { requested.push(submitter); }
    override querySelector(selector: string) {
      if (selector === "[data-recovery-ui]") return recovery;

      if (selector === "[data-continue]") return continueButton;

      return selector.startsWith("textarea[name=answer]") ? answer : null;
    }
  }

  const form = new Form();
  const window = Object.assign(new EventTarget(), { location: { pathname: "/apply/q/1", search: "" }, matchMedia: () => ({ matches: true }) });
  let saved = JSON.stringify({ key: "old-draft", revision: "1", path: "/apply/q/1", answers: { why: "Recovered text" }, savedAt: Date.now() });

  runInNewContext(applyEnhancementScript, {
    HTMLFormElement: Form, HTMLInputElement: class {}, HTMLTextAreaElement: Textarea, HTMLSelectElement: class {}, HTMLElement: Element_, HTMLButtonElement: Button,
    window, URLSearchParams,
    document: { getElementById: () => form, createElement: (tag: string) => tag === "textarea" ? new Textarea() : new Element_() },
    sessionStorage: { getItem: () => saved, setItem(_key: string, value: string) { saved = value; }, removeItem() { saved = ""; } },
  });

  const enter = (target: Element_) => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Enter" });
    Object.defineProperty(event, "target", { value: target });
    form.dispatchEvent(event);

    return event.defaultPrevented;
  };

  const editors = (node: Element_): Element_[] => node instanceof Textarea ? [node] : node.children.flatMap(editors);

  return { answer, enter, editor: editors(recovery)[0], requested };
}

test("Enter in a recovered answer adds a line, and Enter in the current answer still continues", () => {
  const page = recoveryPage();
  assert.ok(page.editor);
  assert.equal(page.enter(page.editor), false, "the browser keeps its line break");
  assert.equal(page.requested.length, 0);
  assert.equal(page.enter(page.answer), true);
  assert.equal(page.requested.length, 1);
});
