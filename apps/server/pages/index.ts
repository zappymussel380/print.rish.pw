/** Page dispatch: which server-rendered page, if any, serves a path. */
import { serveAsset } from "./assets";
import { html } from "./html";
import { pageIntro, renderPage } from "./layout";
import { adminPage, isAdminPath } from "./admin";
import { adminLoginPage, quotationPage } from "./private";
import { publicPages } from "./public";
import { quoteDetailsPage, quotePage } from "./quote";

export type PageHandler = (request: Request) => Promise<Response>;

export function matchPage(pathname: string): PageHandler | null {
  if (pathname.startsWith("/assets/")) return (request) => serveAsset(request, pathname);
  // Browsers ask for /favicon.ico whatever the page links; it is the SVG.
  if (pathname === "/favicon.ico") return (request) => serveAsset(request, "/assets/favicon.svg");
  const page = publicPages[pathname];
  if (page) return (request) => page(request, pathname);
  if (pathname === "/admin/login") return (request) => adminLoginPage(request, pathname);
  if (isAdminPath(pathname)) return async (request) => (await adminPage(request, pathname)) ?? notFoundPage(pathname);
  if (pathname === "/quote") return (request) => quotePage(request, pathname);
  if (pathname === "/quote/details") return (request) => quoteDetailsPage(request, pathname);
  const quotation = /^\/quotation\/([^/]+)\/?$/.exec(pathname);
  if (quotation) {
    let number: string;
    try {
      number = decodeURIComponent(quotation[1]!);
    } catch {
      return null;
    }
    return (request) => quotationPage(request, pathname, number);
  }
  return null;
}

export function notFoundPage(pathname: string): Promise<Response> {
  return renderPage({
    pathname,
    title: "Not found",
    noindex: true,
    status: 404,
    body: html`<div class="container page">${pageIntro("404", "Nothing here", "That page doesn't exist, or it moved.")}
<div class="intro mt-8"><a href="/" class="btn-pill">Back to the start</a></div></div>`,
  });
}
