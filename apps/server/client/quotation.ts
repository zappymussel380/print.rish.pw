/** /quotation/[number]: trade the #token link fragment for the access cookie
 *  (the bridge), or on the confirmed page tidy the URL and offer WhatsApp. */
import { postJson } from "./forms";

const tokenFromHash = () => new URLSearchParams(location.hash.slice(1)).get("token");
const dropHash = () => history.replaceState(null, "", `${location.pathname}${location.search}`);

const bridge = document.querySelector<HTMLElement>("[data-quotation-bridge]");
if (bridge) {
  const number = bridge.dataset.quotationBridge ?? "";
  const show = (state: "checking" | "invalid") => {
    for (const panel of bridge.querySelectorAll<HTMLElement>("[data-state]")) {
      panel.hidden = panel.dataset.state !== state;
    }
  };
  const check = () => {
    const token = tokenFromHash();
    if (!token) {
      show("invalid");
      return;
    }
    show("checking");
    postJson(`/api/quotations/${encodeURIComponent(number)}/access`, { token })
      .then((response) => {
        if (!response.ok) throw new Error("Access denied");
        dropHash();
        location.reload();
      })
      .catch(() => show("invalid"));
  };
  check();
  // A corrected link pasted into this tab only changes the fragment, which
  // does not reload the page.
  window.addEventListener("hashchange", check);
}

const confirmed = document.querySelector<HTMLElement>("[data-quotation-confirmed]");
if (confirmed) {
  if (tokenFromHash()) dropHash();
  // One attempt to open WhatsApp straight away, once per quotation per tab;
  // pop-up blockers may refuse it, and the button is the reliable path.
  const launch = confirmed.querySelector<HTMLAnchorElement>("[data-whatsapp-launch]");
  const key = `wa-launched:${location.pathname}`;
  try {
    if (launch && !sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, "1");
      window.open(launch.href, "_blank", "noopener");
    }
  } catch {
    // Storage blocked: skip the automatic open rather than repeating it.
  }
}
