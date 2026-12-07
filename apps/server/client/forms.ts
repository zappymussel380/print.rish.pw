/** Small helpers shared by the page forms. */

/** POST JSON the way the API's CSRF guard expects (X-Requested-With). */
export function postJson(url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
    body: JSON.stringify(body),
    signal,
  });
}

/** The API's `{ error: { message } }`, or `fallback` for anything else. */
export async function errorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return body.error?.message || fallback;
  } catch {
    return fallback;
  }
}

/** Toggle a submit button between its idle and busy faces. */
export function setBusy(button: HTMLButtonElement, busy: boolean): void {
  button.disabled = busy;
  const idle = button.querySelector<HTMLElement>("[data-idle]");
  const working = button.querySelector<HTMLElement>("[data-busy]");
  if (idle) idle.hidden = busy;
  if (working) working.hidden = !busy;
}

/** Show `text` in an element, or hide it when empty. */
export function showText(element: HTMLElement | null, text: string): void {
  if (!element) return;
  element.textContent = text;
  element.hidden = !text;
}
