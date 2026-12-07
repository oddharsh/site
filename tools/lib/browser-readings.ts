// browser-readings.ts: readings both browser checks take from a live page.
import type { Page } from "playwright-core";
import { createHash } from "node:crypto";

/** Every scroller wider than its box, with the leaf elements that stick out. */
export const overflows = (page: Page) =>
  page.evaluate(() => {
    const name = (el: Element) => el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "") + (el.classList.length ? `.${el.classList[0]}` : "");
    const found: string[] = [];
    for (const box of [document.documentElement, ...document.querySelectorAll("main, .content")]) {
      if (box.scrollWidth <= box.clientWidth + 1) continue;
      const edge = box.getBoundingClientRect().left + box.clientWidth + 1;
      const past = (el: Element) => el.getBoundingClientRect().right > edge;
      const clips = (el: Element) => getComputedStyle(el).overflowX !== "visible";
      const culprits: string[] = [];
      for (const el of box.querySelectorAll("*")) {
        if (!past(el) || [...el.children].some(past)) continue;
        let up = el.parentElement;
        while (up && up !== box && !clips(up)) up = up.parentElement;
        if (up === box) culprits.push(`${name(el)} +${Math.round(el.getBoundingClientRect().right - edge)}px`);
      }
      // Unbroken text spills out of a box that stays narrow, so no box sticks
      // out (worst-case.ts found it on /guestbook, 2026-12-02). Name the
      // innermost unclipped element whose content is wider than it.
      const spills = (el: Element) => !clips(el) && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0;
      if (!culprits.length) {
        for (const el of box.querySelectorAll("*")) {
          if (spills(el) && ![...el.querySelectorAll("*")].some(spills)) culprits.push(`${name(el)} text +${el.scrollWidth - el.clientWidth}px`);
        }
      }
      found.push(`${name(box)} is ${box.scrollWidth}px in a ${box.clientWidth}px box: ${culprits.slice(0, 4).join(", ") || "no leaf found"}`);
    }
    return found;
  });

/**
 * What a csp failure leaves out: whether the policy that came back names each
 * inline script in the body that came back. Issue 1814's nightly failures
 * rotated pages and never reproduced by hand (0 of 9 pages on 2026-11-30), and
 * the violation alone can't tell a body and a header from two versions apart
 * from a script nobody hashed. Data blocks (JSON, JSON-LD) never execute and
 * are skipped; every other type, the bare tag included, is checked.
 */
export function inlineScriptsAgainstPolicy(policy: string, html: string): string[] {
  const scriptSrc = policy.split(";").find((d) => /^\s*script-src(?:-elem)?\s/.test(d)) ?? "";
  const listed = new Set(scriptSrc.match(/'sha256-[A-Za-z0-9+/=]+'/g)?.map((h) => h.slice(1, -1)));
  const found: string[] = [];
  for (const [, attrs, body] of html.matchAll(/<script(?![^>]*\ssrc=)([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const type = /\stype=["']?([^"'\s>]+)/i.exec(attrs)?.[1].toLowerCase();
    if (type && /json/.test(type)) continue;
    const hash = `sha256-${createHash("sha256").update(body).digest("base64")}`;
    found.push(`${hash} ${listed.has(hash) ? "listed" : "MISSING"}`);
  }
  return found;
}
