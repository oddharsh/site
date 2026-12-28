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
 * Every drawn control that ends past the viewport's right edge where no
 * sideways scroller can bring it back. overflows() can't see these: a clipping
 * ancestor keeps the overhang out of every scroller's scrollWidth. The one on
 * /garage/html-over-js was a `content-visibility: auto` section, which clips
 * while its computed overflow-x still reads `visible` (gotcha 140), so this
 * asks how far each scroller really scrolls and never who clips. A scroller
 * counts only when its own box fits. When the one that reaches is main.content,
 * the page drags sideways and overflows() is the reading that says so.
 *
 * A fold Chrome is skipping can answer with rects from before a resize: on
 * 2026-12-15 a slot on /garage/tooltips still read its 390px edge, 362px, in a
 * 360px window, on 60 of 60 loads and 2 frames later too. So each one is
 * measured under the containment content-visibility gives it on screen, which
 * lays it out and clips it the same, and put back after.
 */
export const unreachable = (page: Page) =>
  page.evaluate(() => {
    const name = (el: Element) => el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "") + (el.classList.length ? `.${el.classList[0]}` : "");
    const edge = document.documentElement.clientWidth + 1;
    const scrollsTo = (right: number, box: Element) => {
      if (!/auto|scroll/.test(getComputedStyle(box).overflowX)) return false;
      const { left, right: boxRight } = box.getBoundingClientRect();
      return boxRight <= edge && right - left + box.scrollLeft <= box.scrollWidth + 1;
    };
    const folds = [...document.querySelectorAll<HTMLElement>("*")].filter((el) => getComputedStyle(el).contentVisibility === "auto");
    const styles = folds.map((el) => el.getAttribute("style"));
    for (const el of folds) {
      el.style.contentVisibility = "visible";
      el.style.contain = "layout style paint";
    }
    const found: string[] = [];
    for (const el of document.querySelectorAll("button, a, input, label, summary")) {
      const { right, width, height } = el.getBoundingClientRect();
      if (right <= edge || !width || !height || !el.checkVisibility({ visibilityProperty: true })) continue;
      let up = el.parentElement;
      while (up && !scrollsTo(right, up)) up = up.parentElement;
      if (!up) found.push(`${name(el)} "${(el.textContent ?? "").trim().slice(0, 24)}" ends at ${Math.round(right)}px and nothing scrolls to it`);
    }
    folds.forEach((el, i) => {
      const style = styles[i];
      if (style === null) el.removeAttribute("style");
      else el.style.cssText = style;
    });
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
