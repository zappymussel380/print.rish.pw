/** /admin/login: posts the password, then goes to ?next= (admin paths only). */
import { errorMessage, postJson, setBusy, showText } from "./forms";

const form = document.querySelector<HTMLFormElement>("[data-login-form]");
if (form) {
  const password = form.elements.namedItem("password") as HTMLInputElement;
  const submit = form.querySelector<HTMLButtonElement>("[data-submit]")!;
  const formError = form.querySelector<HTMLElement>("[data-form-error]");

  const sync = () => (submit.disabled = !password.value);
  password.addEventListener("input", sync);
  sync(); // the browser may have autofilled it

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!password.value) return;
    setBusy(submit, true);
    showText(formError, "");
    password.removeAttribute("aria-invalid");
    try {
      const response = await postJson("/api/admin/login", { password: password.value });
      if (!response.ok) throw new Error(await errorMessage(response, "Login failed"));
      const next = new URLSearchParams(location.search).get("next");
      // Same-origin admin paths only; never "//host" or another site.
      location.assign(next && /^\/admin(?:[/?#]|$)/.test(next) ? next : "/admin");
    } catch (error) {
      showText(formError, error instanceof Error ? error.message : "Login failed");
      password.setAttribute("aria-invalid", "true");
      setBusy(submit, false);
    }
  });
}
