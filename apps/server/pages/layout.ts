/**
 * The page shell shared by every server-rendered page: <head>, skip link,
 * header, footer. Mirrors apps/web/app/layout.tsx and components/shell/*.
 */
import { accentCss, listJoin, materialFamily, MATERIAL_IDS, splitBrand } from "@print/shared";
import { getCatalogAvailability } from "../lib/catalog-availability";
import { getPricing } from "../lib/pricing-settings";
import { getSiteProfile } from "../lib/site-profile";
import { assetUrl, type ClientEntry } from "./assets";
import { html, raw, type SafeHtml } from "./html";
import { icon } from "./icons";

export const NAV = [
  { href: "/quote", label: "Get a quote" },
  { href: "/find-models", label: "Find models" },
  { href: "/recent-prints", label: "Recent prints" },
  { href: "/pricing", label: "Pricing" },
  { href: "/materials", label: "Materials" },
  { href: "/faq", label: "FAQ" },
  { href: "/contact", label: "Contact" },
] as const;

export interface PageOptions {
  pathname: string;
  /** Page title; the brand is appended. Omit for the brand's own title. */
  title?: string;
  description?: string;
  noindex?: boolean;
  /** Client modules this page needs besides the shared "site" one. */
  scripts?: ClientEntry[];
  body: SafeHtml;
  status?: number;
}

/** The site-wide description (apps/web layout's generateMetadata). */
async function defaultDescription(): Promise<string> {
  const [availability, { catalog }] = await Promise.all([getCatalogAvailability(), getPricing()]);
  const families = [...new Set(MATERIAL_IDS.filter((m) => availability.materials[m]).map(materialFamily))];
  const printer = catalog.printers[catalog.defaultPrinterId]!.name;
  const offer = families.length > 0 ? `${listJoin(families)} on a ${printer}` : `Printed on a ${printer}`;
  return `Upload STL, 3MF, OBJ or AMF models and get an instant, transparent 3D-printing quotation. ${offer}, priced from real slicing data.`;
}

// A bare domain in the footer note ("A rish.pw project") becomes a link.
const DOMAIN = /\b([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})\b/i;

function footerNote(note: string): SafeHtml {
  const match = DOMAIN.exec(note);
  if (!match) return html`${note}`;
  const [domain] = match;
  return html`${note.slice(0, match.index)}<a href="https://${domain}" class="text-link">${domain}</a>${note.slice(match.index + domain.length)}`;
}

function isActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

export async function renderPage(options: PageOptions): Promise<Response> {
  const profile = await getSiteProfile();
  const brand = splitBrand(profile.brandName);
  const title = options.title
    ? `${options.title} — ${profile.brandName}`
    : profile.tagline
      ? `${profile.brandName} — ${profile.tagline}`
      : profile.brandName;
  const description = options.description ?? (await defaultDescription());
  // Built from the preset table only (no text the owner typed), so it's safe
  // to inline; the default accent needs none.
  const accent = accentCss(profile.accent);
  const scripts = await Promise.all(["site" as const, ...(options.scripts ?? [])].map((name) => assetUrl(name)));

  const document = html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
${options.noindex ? raw('<meta name="robots" content="noindex, nofollow">') : ""}
<link rel="icon" href="${await assetUrl("favicon.svg")}" type="image/svg+xml">
<link rel="preload" href="/assets/fonts/inter-var.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${await assetUrl("site.css")}">
${accent ? html`<style id="site-accent">${raw(accent)}</style>` : ""}
<script src="${await assetUrl("theme-init")}"></script>
${scripts.map((src) => html`<script type="module" src="${src}"></script>`)}
</head>
<body>
<a href="#main" class="skip-link btn-pill">Skip to content</a>
<header class="site-header">
  <div class="header-inner">
    <a href="/" class="brand">${icon("printer", "icon", 1.6)}<span><span class="brand-accent">${brand.accent}</span>${brand.rest ? html`<span class="brand-rest">${brand.rest}</span>` : ""}</span></a>
    <nav aria-label="Main" class="main-nav">
      ${NAV.map((item) => html`<a href="${item.href}"${isActive(options.pathname, item.href) ? raw(' aria-current="page"') : ""}>${item.label}</a>`)}
    </nav>
    <div class="header-actions">
      <button type="button" class="icon-btn" data-theme-toggle aria-label="Theme" title="Theme">${icon("monitor")}</button>
      <button type="button" class="icon-btn menu-btn" data-menu-toggle aria-expanded="false" aria-controls="mobile-nav" aria-label="Open menu">${icon("menu")}</button>
    </div>
  </div>
  <nav id="mobile-nav" aria-label="Main" class="mobile-nav" hidden>
    ${NAV.map((item) => html`<a href="${item.href}">${item.label}</a>`)}
  </nav>
</header>
<main id="main">
${options.body}
</main>
<footer class="site-footer">
  <div class="footer-inner">
    <nav aria-label="Footer" class="footer-nav">
      ${NAV.map((item) => html`<a href="${item.href}">${item.label}</a>`)}
    </nav>
    <p>${footerNote(profile.footerNote || profile.brandName)}${profile.city ? ` · ${profile.city}, India` : " · India"}</p>
  </div>
</footer>
</body>
</html>
`;
  return new Response(document.value, {
    status: options.status ?? 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

/** Eyebrow + display title + lede: the standard section opener (PageIntro). */
export function pageIntro(eyebrow: string, title: string, lede?: string | SafeHtml): SafeHtml {
  return html`<div class="intro">
  <p class="eyebrow">${eyebrow}</p>
  <h1 class="display-title mt-3">${title}</h1>
  <div class="intro-lede">${lede ? html`<p class="lede">${lede}</p>` : ""}</div>
  <div class="accent-divider mt-8" aria-hidden="true"></div>
</div>`;
}
