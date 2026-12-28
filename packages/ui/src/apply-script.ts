export const applyEnhancementScript = String.raw`
(() => {
  const storageName = "tiger-team-apply-recovery";
  const maxStorageUnits = 28_000;
  const maxAgeMs = 24 * 60 * 60 * 1_000;
  const form = document.getElementById("apply-form");

  if (!(form instanceof HTMLFormElement)) {
    if (document.querySelector("[data-recovery-terminal]")) {
      try { sessionStorage.removeItem(storageName); } catch {}
    }
    return;
  }

  const path = window.location.pathname;
  const query = new URLSearchParams(window.location.search);
  const key = form.dataset.recoveryKey || "";
  const revision = form.dataset.recoveryRevision || "";
  const currentAnswers = readObject(form.dataset.recoveryAnswers);
  const recoveryEnabled = form.hasAttribute("data-recovery-expired");
  let preserveRecovery = false;
  const other = form.querySelector("input[name=answer_other]");
  const initialAnswer = formAnswer();
  const offline = document.createElement("p");
  offline.className = "err";
  offline.id = "apply-offline";
  offline.setAttribute("role", "alert");
  offline.hidden = true;
  form.append(offline);

  function normalizeAnswers(value) {
    if (value === null || Array.isArray(value) || typeof value !== "object") return {};
    const result = {};

    for (const [name, answer] of Object.entries(value)) {
      if (typeof answer === "string" && answer.length <= 3_200) result[name] = answer;
    }

    return result;
  }

  function readObject(value) {
    if (!value) return {};

    try {
      return normalizeAnswers(JSON.parse(value));
    } catch {
      return {};
    }
  }

  function readRecovery() {
    try {
      const raw = sessionStorage.getItem(storageName);
      if (!raw || raw.length > maxStorageUnits) return null;
      const value = JSON.parse(raw);

      if (value === null || Array.isArray(value) || typeof value !== "object"
        || typeof value.key !== "string" || typeof value.revision !== "string"
        || typeof value.path !== "string" || !Number.isSafeInteger(value.savedAt)
        || Date.now() - value.savedAt > maxAgeMs || value.answers === null
        || typeof value.answers !== "object" || Array.isArray(value.answers)) return null;

      return {
        key: value.key,
        revision: value.revision,
        path: value.path,
        savedAt: value.savedAt,
        answers: normalizeAnswers(value.answers),
      };
    } catch {
      return null;
    }
  }

  function writeRecovery(answer) {
    if (!key || !revision || preserveRecovery) return;

    const previous = readRecovery();
    const answers = { ...currentAnswers };

    if (previous && previous.key === key && previous.revision === revision) Object.assign(answers, previous.answers);

    const questionKey = form.dataset.questionKey;
    if (questionKey && answer !== undefined) answers[questionKey] = answer;

    storeRecovery({ key, revision, answers, path, savedAt: Date.now() });
  }

  function storeRecovery(value) {
    try {
      const raw = JSON.stringify(value);
      if (raw.length <= maxStorageUnits) sessionStorage.setItem(storageName, raw);
    } catch {
    }
  }

  function clearRecovery() {
    try { sessionStorage.removeItem(storageName); } catch {}
  }

  function formAnswer() {
    const radio = form.querySelector("input[type=radio][name=answer]:checked");
    if (radio instanceof HTMLInputElement) {
      return radio.value === "other" && other instanceof HTMLInputElement ? "other:" + other.value : radio.value;
    }
    const field = form.querySelector("textarea[name=answer], select[name=answer], input:not([type=radio])[name=answer]");
    return field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement ? field.value : undefined;
  }

  let submitting = false;
  function submit(submitter) {
    if (submitting) return;
    writeRecovery(formAnswer());
    submitting = true;

    const button = submitter instanceof HTMLButtonElement ? submitter : null;
    const action = button?.hasAttribute("formaction") ? button.formAction : form.getAttribute("action") || window.location.href;
    const values = new URLSearchParams();
    for (const [name, value] of new FormData(form)) {
      if (typeof value === "string") values.append(name, value);
    }
    if (button?.name) values.set(button.name, button.value);
    const controls = Array.from(form.elements).filter(control =>
      (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement
        || control instanceof HTMLSelectElement || control instanceof HTMLButtonElement) && !control.disabled);
    for (const control of controls) control.disabled = true;
    form.setAttribute("aria-busy", "true");
    const unlock = () => {
      for (const control of controls) control.disabled = false;
      form.removeAttribute("aria-busy");
      submitting = false;
    };

    fetch(action, { method: "POST", body: values, credentials: "same-origin", headers: { "Content-Type": "application/x-www-form-urlencoded" }, redirect: "follow" })
      .then(async response => {
        if (response.redirected) {
          window.location.assign(response.url);
          return;
        }

        const text = await response.text();
        unlock();
        if (text.includes("<!doctype")) {
          document.open();
          document.write(text);
          document.close();
          return;
        }
        showOffline(submitter);
      })
      .catch(() => {
        unlock();
        showOffline(submitter);
      });
  }

  function showOffline(submitter) {
    offline.hidden = false;
    offline.textContent = "Your answer is still here. Check your connection and try again.";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "link";
    retry.textContent = "Try again";
    retry.addEventListener("click", () => {
      offline.hidden = true;
      submit(submitter);
    });
    offline.append(" ", retry);
  }

  function setAnswer(answer) {
    const isOther = other instanceof HTMLInputElement && answer.startsWith("other:");
    if (isOther) other.value = answer.slice("other:".length);
    const choice = isOther ? "other" : answer;
    for (const radio of form.querySelectorAll("input[type=radio][name=answer]")) {
      if (radio instanceof HTMLInputElement) radio.checked = radio.value === choice;
    }
    const field = form.querySelector("textarea[name=answer], select[name=answer], input:not([type=radio])[name=answer]");
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) field.value = answer;
  }

  function recoveryEditor(stored) {
    const recovery = form.querySelector("[data-recovery-ui]");
    if (!(recovery instanceof HTMLElement)) return;
    if (query.get("recovery") === "retry") {
      const button = recovery.querySelector("[data-recover]");
      if (button instanceof HTMLElement) button.hidden = true;
      const message = document.createElement("p");
      message.textContent = "The new draft already has answers. Copy any text you need from below into the form. The saved answers have not changed.";
      recovery.prepend(message);
    }
    preserveRecovery = true;
    recovery.hidden = false;
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Review or change the answers kept in this tab";
    details.append(summary);
    for (const [name, answer] of Object.entries(stored.answers)) {
      const label = document.createElement("label");
      label.textContent = name.charAt(0).toUpperCase() + name.slice(1);
      const field = document.createElement("textarea");
      field.value = answer;
      field.maxLength = 3_200;
      field.addEventListener("input", () => {
        stored.answers[name] = field.value;
        stored.savedAt = Date.now();
        storeRecovery(stored);
      });
      label.append(field);
      details.append(label);
    }
    recovery.prepend(details);
  }

  function restoreOrClear() {
    const stored = readRecovery();
    const answer = stored?.answers[form.dataset.questionKey];
    if (stored?.key === key && stored.revision === revision) {
      if (answer !== undefined) setAnswer(answer);
    } else if (stored && recoveryEnabled) {
      recoveryEditor(stored);
      return;
    } else if (stored?.key === key && query.has("retry")) {
      if (answer !== undefined && answer !== initialAnswer) {
        preserveRecovery = true;
        const conflict = document.createElement("div");
        conflict.className = "err";
        conflict.setAttribute("role", "alert");
        const message = document.createElement("p");
        message.textContent = "Another page saved this draft. The form shows that saved answer. Your answer from this tab is below; it has not replaced the saved answer.";
        const copy = document.createElement("textarea");
        copy.value = answer;
        copy.readOnly = true;
        copy.setAttribute("aria-label", "Answer kept in this tab");
        const use = document.createElement("button");
        use.type = "button";
        use.textContent = "Use my answer in this form";
        use.addEventListener("click", () => {
          preserveRecovery = false;
          clearRecovery();
          setAnswer(answer);
          writeRecovery(answer);
          conflict.remove();
        });
        conflict.append(message, copy, use);
        form.append(conflict);
        return;
      }
    }
    writeRecovery(formAnswer());
  }

  function recover() {
    const stored = readRecovery();
    if (!stored || !key || stored.key === key && Object.keys(stored.answers).length === 0) return;

    const target = document.createElement("input");
    target.type = "hidden";
    target.name = "recovery_key";
    target.value = stored.key;
    const payload = document.createElement("input");
    payload.type = "hidden";
    payload.name = "recovery_answers";
    payload.value = JSON.stringify(stored.answers);
    form.append(target, payload);
    form.setAttribute("action", "/apply/recover");
    form.method = "post";
    submitting = true;
    form.noValidate = true;
    HTMLFormElement.prototype.submit.call(form);
  }

  restoreOrClear();
  const invalid = form.querySelector("[aria-invalid=\"true\"]");
  if (invalid instanceof HTMLElement) {
    const focusTarget = invalid.querySelector("input:checked, input, textarea") || invalid;
    if (focusTarget instanceof HTMLElement) focusTarget.focus();
  }

  const expiry = form.querySelector("[data-expiry-delay]");
  const warning = form.querySelector("#apply-expiry");
  if (expiry instanceof HTMLElement && warning instanceof HTMLElement) {
    const delay = Number(expiry.dataset.expiryDelay);
    warning.hidden = true;
    if (Number.isSafeInteger(delay) && delay > 0) {
      setTimeout(() => { warning.hidden = false; }, delay);
    } else {
      warning.hidden = false;
    }
  }

  form.addEventListener("input", () => {
    submitting = false;
    writeRecovery(formAnswer());
  });

  form.addEventListener("submit", event => {
    const submitter = event.submitter instanceof HTMLElement ? event.submitter : null;
    if (preserveRecovery) {
      preserveRecovery = false;
      clearRecovery();
    }
    if (form.dataset.n === "review") return;
    event.preventDefault();
    submit(submitter);
  });

  form.querySelector("[data-recover]")?.addEventListener("click", recover);

  if (window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
    const submitButton = form.querySelector("[data-continue]");
    if (submitButton instanceof HTMLButtonElement && !submitButton.disabled && HTMLFormElement.prototype.requestSubmit) {
      for (const hint of form.querySelectorAll("[data-enhancement]")) {
        if (hint instanceof HTMLElement) hint.hidden = false;
      }
      form.addEventListener("keydown", event => {
        if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.repeat) return;
        const target = event.target;
        if (!target.name) return;
        if (!(target instanceof HTMLTextAreaElement) && !(target instanceof HTMLInputElement && (target.type === "radio" || target.classList.contains("line")))) return;
        event.preventDefault();
        form.requestSubmit(submitButton);
      });
    }
  }

  window.addEventListener("beforeunload", event => {
    if (!submitting && formAnswer() !== initialAnswer) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  window.addEventListener("pagehide", () => writeRecovery(formAnswer()));
})();
`;
