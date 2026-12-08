/**
 * /admin: filter the quotations table, change a status, regenerate a PDF,
 * delete. The table is server-rendered; every change reloads it.
 */
import { api, messageOf, reloadPage, restoreView } from "./admin/kit";

const TERMINAL = new Set(["COMPLETED", "DELIVERED", "CANCELLED"]);
const label = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

const table = document.querySelector<HTMLTableElement>(".quotations-table");
if (table) init(table);

function init(table: HTMLTableElement) {
  const search = document.querySelector<HTMLInputElement>("[data-search]")!;
  const filter = document.querySelector<HTMLSelectElement>("[data-filter]")!;
  const empty = document.querySelector<HTMLElement>("[data-empty]")!;
  const rows = [...table.querySelectorAll<HTMLTableRowElement>("tr[data-row]")];

  const apply = () => {
    const q = search.value.trim().toLowerCase();
    const status = filter.value;
    let shown = 0;
    for (const row of rows) {
      const visible = (status === "ALL" || row.dataset.status === status) && (!q || row.dataset.search!.includes(q));
      row.hidden = !visible;
      if (visible) shown += 1;
    }
    empty.hidden = shown > 0;
  };
  search.addEventListener("input", apply);
  filter.addEventListener("change", apply);
  apply(); // the browser may have restored the fields
  restoreView();

  const busy = (row: HTMLTableRowElement, on: boolean) => {
    for (const el of row.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button, select")) el.disabled = on;
  };

  table.addEventListener("change", async (event) => {
    const select = event.target as HTMLSelectElement;
    if (!select.matches("[data-status-select]")) return;
    const row = select.closest<HTMLTableRowElement>("tr[data-row]")!;
    const { id, number, status: current } = row.dataset as { id: string; number: string; status: string };
    const status = select.value;
    // Finishing an order is one-way: it can move between Completed, Delivered
    // and Cancelled afterwards, but never back to an open status.
    if (TERMINAL.has(status) && !TERMINAL.has(current) && !confirm(`Mark ${number} as ${label(status)}? A finished quotation can't be reopened.`)) {
      select.value = current;
      return;
    }
    busy(row, true);
    const result = await api(`/api/admin/quotations/${id}`, { method: "PATCH", json: { status } });
    if (!result.ok) alert(messageOf(result, `Changing the status of ${number} failed.`));
    reloadPage();
  });

  table.addEventListener("click", async (event) => {
    const target = (event.target as Element).closest<HTMLButtonElement>("button[data-regenerate], button[data-delete]");
    if (!target) return;
    const row = target.closest<HTMLTableRowElement>("tr[data-row]")!;
    const { id, number } = row.dataset as { id: string; number: string };
    if (target.matches("[data-delete]")) {
      if (!confirm(`Delete quotation ${number}? This removes its files and cannot be undone.`)) return;
      busy(row, true);
      await api(`/api/admin/quotations/${id}`, { method: "DELETE" });
    } else {
      busy(row, true);
      const result = await api(`/api/admin/quotations/${id}/regenerate-pdf`, { method: "POST" });
      if (!result.ok) alert(`Regenerating the PDF for ${number} failed.`);
    }
    reloadPage();
  });
}
