// Applies an explicit theme override before first paint. With no saved
// override, CSS follows the browser's preferred colour scheme. Loaded as a
// classic blocking script in <head>, so it runs before the body renders.
try {
  const saved = localStorage.getItem("print-farm-theme");
  const root = document.documentElement;
  if (saved === "light" || saved === "dark") root.setAttribute("data-theme", saved);
  else root.removeAttribute("data-theme");
} catch {
  // Some in-app browsers block localStorage; the browser theme applies.
}
