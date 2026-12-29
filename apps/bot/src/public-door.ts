import { contentSecurityPolicy, renderPage, type SiteLink } from "@tiger/ui";
import { escapeHtml } from "@tiger/ui/escape-html";

export interface PublicDoorOptions {
  readonly id: string;
  readonly currentPath: "/addon" | "/events";
  readonly title: string;
  readonly lede: string;
  readonly summary?: string;
  readonly signInHref: string;
  readonly memberNote: string;
  readonly imageBase: string;
  readonly imageAlt: string;
  readonly extraHtml?: string;
  readonly headOnly?: boolean;
}

function publicNavLinks(currentPath: "/addon" | "/events"): readonly SiteLink[] {
  return [
    { href: "/raiding", label: "How we raid" },
    { href: "/team", label: "The team" },
    { href: "/loot-system", label: "Loot system" },
    { href: "/addon", label: "Addon", current: currentPath === "/addon" },
    { href: "/events", label: "Events", current: currentPath === "/events" },
    { href: "/apply", label: "Apply" },
  ];
}

export function renderPublicDoorResponse(options: PublicDoorOptions): Response {
  const summaryHtml = options.summary === undefined ? "" : `<p>${escapeHtml(options.summary)}</p>`;
  const image600 = escapeHtml(`${options.imageBase}-600.webp`);
  const imageFull = escapeHtml(`${options.imageBase}.webp`);

  const doorHtml = `<section class="door" aria-label="${escapeHtml(options.title)}">
  <div class="door-copy">
    ${summaryHtml}
    <div class="door-actions">
      <a class="door-signin" href="${escapeHtml(options.signInHref)}">Member sign-in with Discord</a>
    </div>
    <p class="door-note">${escapeHtml(options.memberNote)}</p>
    <p class="door-apply">New here? <a class="more" href="/apply">Apply to Tiger Team</a></p>
  </div>
  <div class="door-media">
    <img src="${imageFull}" srcset="${image600} 600w, ${imageFull} 1200w" sizes="(max-width: 860px) 100vw, 48vw" alt="${escapeHtml(options.imageAlt)}" width="1200" height="991">
  </div>
</section>${options.extraHtml ?? ""}`;

  const html = renderPage({
    id: options.id,
    title: options.title,
    lede: options.lede,
    name: "Tiger Team",
    back: "Back to the site",
    wide: true,
    nav: publicNavLinks(options.currentPath),
    bodyHtml: doorHtml,
  });

  return new Response(options.headOnly === true ? null : html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": contentSecurityPolicy,
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "X-Robots-Tag": "noindex, nofollow",
      "Vary": "Cookie",
    },
  });
}
