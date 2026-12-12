/** /admin/login: posts the password, then goes to ?next= (admin paths only).
 *  On a new shop, the first-run form creates the password with the setup code. */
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

const claim = document.querySelector<HTMLFormElement>("[data-claim-form]");
if (claim) {
  const field = (name: string) => claim.elements.namedItem(name) as HTMLInputElement;
  const code = field("code");
  const password = field("password");
  const confirm = field("confirm");
  const submit = claim.querySelector<HTMLButtonElement>("[data-submit]")!;
  const formError = claim.querySelector<HTMLElement>("[data-form-error]");

  // Always pressable: a greyed-out button that never says why is a dead end.
  // Pressing it says exactly what's missing instead.
  const MIN = Number(password.minLength) > 0 ? Number(password.minLength) : 10;
  submit.disabled = false;
  const problem = (): [HTMLInputElement, string] | null => {
    if (!code.value.trim()) return [code, "Enter the setup code from the container's log."];
    if (password.value.length < MIN) return [password, `Use at least ${MIN} characters for the password.`];
    if (new TextEncoder().encode(password.value).length > 72) return [password, "That password is too long (72 characters at most)."];
    if (password.value !== confirm.value) return [confirm, "The two passwords don't match."];
    return null;
  };

  claim.addEventListener("submit", async (event) => {
    event.preventDefault();
    showText(formError, "");
    for (const input of [code, password, confirm]) input.removeAttribute("aria-invalid");
    const wrong = problem();
    if (wrong) {
      showText(formError, wrong[1]);
      wrong[0].setAttribute("aria-invalid", "true");
      wrong[0].focus();
      return;
    }
    confirm.removeAttribute("aria-invalid");
    setBusy(submit, true);
    try {
      const response = await postJson("/api/admin/claim", { code: code.value, password: password.value });
      if (!response.ok) throw new Error(await errorMessage(response, "That didn't work"));
      location.assign("/admin");
    } catch (error) {
      showText(formError, error instanceof Error ? error.message : "That didn't work");
      setBusy(submit, false);
    }
  });
}
