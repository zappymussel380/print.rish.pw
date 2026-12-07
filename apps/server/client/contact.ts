/** /contact: the message form, sent as JSON to /api/contact. */
import { emailSuggestions, isProbablyEmail } from "@print/shared/email-hint";
import { errorMessage, postJson, setBusy, showText } from "./forms";

const form = document.querySelector<HTMLFormElement>("[data-contact-form]");
const sent = document.querySelector<HTMLElement>("[data-contact-sent]");

if (form && sent) {
  const email = form.elements.namedItem("email") as HTMLInputElement;
  const suggestions = form.querySelector<HTMLElement>("[data-suggestions]")!;
  const emailNote = form.querySelector<HTMLElement>("[data-email-note]");
  const formError = form.querySelector<HTMLElement>("[data-form-error]");
  const submit = form.querySelector<HTMLButtonElement>("[data-submit]")!;
  let noteTimer: ReturnType<typeof setTimeout> | undefined;

  const validateEmail = () =>
    showText(emailNote, email.value && !isProbablyEmail(email.value) ? "Email looks invalid." : "");
  const markEmail = () => {
    if (emailNote && !emailNote.hidden) email.setAttribute("aria-invalid", "true");
    else email.removeAttribute("aria-invalid");
  };

  function renderSuggestions(list: string[]) {
    suggestions.replaceChildren(
      ...list.map((value) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "suggestion";
        button.textContent = value;
        // Keep focus in the input so its blur doesn't hide the list first.
        button.addEventListener("mousedown", (event) => event.preventDefault());
        button.addEventListener("click", () => {
          email.value = value;
          renderSuggestions([]);
          validateEmail();
          markEmail();
        });
        return button;
      }),
    );
    suggestions.hidden = list.length === 0;
  }

  email.addEventListener("input", () => {
    renderSuggestions(emailSuggestions(email.value));
    // Validate a beat after typing stops, so it doesn't nag mid-type.
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => {
      validateEmail();
      markEmail();
    }, 1800);
  });
  email.addEventListener("focus", () => renderSuggestions(emailSuggestions(email.value)));
  email.addEventListener("blur", () => {
    clearTimeout(noteTimer);
    validateEmail();
    markEmail();
    // Delay so a suggestion click registers before the list hides.
    setTimeout(() => renderSuggestions([]), 160);
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!isProbablyEmail(email.value)) {
      showText(emailNote, "Email looks invalid.");
      markEmail();
      return;
    }
    const data = Object.fromEntries(new FormData(form)) as Record<string, string>;
    setBusy(submit, true);
    showText(formError, "");
    try {
      const response = await postJson("/api/contact", {
        name: data.name ?? "",
        email: data.email ?? "",
        subject: data.subject ?? "",
        message: data.message ?? "",
      });
      if (!response.ok) {
        showText(formError, await errorMessage(response, "Couldn't send that. Please try again."));
        return;
      }
      form.reset();
      renderSuggestions([]);
      showText(emailNote, "");
      markEmail();
      form.hidden = true;
      sent.hidden = false;
    } catch {
      showText(formError, "Network error. Please try again.");
    } finally {
      setBusy(submit, false);
    }
  });

  sent.querySelector("[data-send-another]")?.addEventListener("click", () => {
    sent.hidden = true;
    form.hidden = false;
    form.querySelector<HTMLInputElement>("input")?.focus();
  });
}
