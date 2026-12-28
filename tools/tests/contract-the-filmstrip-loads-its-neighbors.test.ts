// The /photos Filmstrip loads the photos either side of the one it shows, so
// Next and Previous paint without a round trip. This runs the shipped
// photos-view.ts against a small DOM fixture and reads which URLs each step
// asks for. Whether a browser then downloads each one once is outside its
// reach: in Chrome on 2026-12-26, 20 steps made 22 requests for frame photos
// (21 shown, 1 ahead), none of them twice.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { browserJavaScript } from "../lib/browser-source.ts";

const CLIENT = browserJavaScript(readFileSync(new URL("../../src/client/photos-view.ts", import.meta.url), "utf8"), "client.ts");

/** An element that parses the <picture>s written into it and invents any single child it is asked for. */
class El {
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  style = {};
  children: El[] = [];
  textContent = "";
  hidden = false;
  disabled = false;
  scrollLeft = 0;
  all: Record<string, El[]> = {};
  one: Record<string, El> = {};
  listeners: Record<string, (event: object) => void> = {};
  classList = { add() {} };
  get lastElementChild() {
    return this.children.at(-1) ?? null;
  }
  set innerHTML(html: string) {
    this.children = [...html.matchAll(/<picture>(.*?)<\/picture>/g)].map(([, inside]) => {
      const picture = new El();
      picture.children = [...inside.matchAll(/<(?:source|img)([^>]*)>/g)].map(([, written]) => {
        const el = new El();
        for (const [, name, value] of written.matchAll(/([\w-]+)="([^"]*)"/g)) el.attrs.set(name, value);
        return el;
      });
      return picture;
    });
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  querySelector(selector: string) {
    return (this.one[selector] ??= new El());
  }
  querySelectorAll(selector: string) {
    return this.all[selector] ?? [];
  }
  addEventListener(name: string, listener: (event: object) => void) {
    this.listeners[name] = listener;
  }
  getBoundingClientRect() {
    return { left: 0, right: 0, top: 0, bottom: 0 };
  }
  closest() {
    return this;
  }
  matches() {
    return false;
  }
  before() {}
  focus() {}
  showPopover() {}
}

/** The first tile names its 600px tier in an attribute, a deferred one in data-srcset, as photos.ts renders them. */
const tile = (n: number) => {
  const el = new El();
  const img = el.querySelector("img");
  img.dataset = { photoJpg: `/i/${n}.jpg`, ...(n === 1 ? { photoAvif: "/i/1.avif" } : { srcset: `/i/${n}-400.avif 400w, /i/${n}.avif 600w` }) };
  el.querySelector(".ph-name").textContent = `photo${n}`;
  return el;
};

function filmstrip(count: number, connection?: { saveData: boolean }) {
  const main = new El(),
    menu = new El(),
    sheet = new El(),
    created: El[] = [];
  menu.all["[data-view]"] = ["filmstrip", "thumbnails"].map((view) => Object.assign(new El(), { dataset: { view } }));
  sheet.all[".ph"] = Array.from({ length: count }, (_, i) => tile(i + 1));
  const byId: Record<string, El> = { main, "ph-view": new El(), "ph-views": menu };
  runInNewContext(CLIENT, {
    document: {
      getElementById: (id: string) => byId[id],
      querySelector: (selector: string) => (selector === ".sheet" ? sheet : new El()),
      createElement: () => {
        created.push(new El());
        return created.at(-1);
      },
    },
    navigator: { connection },
    fetch: () => new Promise(() => {}),
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
    },
    HTMLElement: El,
    HTMLButtonElement: El,
    Element: El,
    Node: El,
  });
  const pick = (item: El) => item.listeners.click({ currentTarget: item });
  pick(menu.all["[data-view]"][0]);
  const film = created.find((el) => el.listeners.click)!;
  const frame = film.querySelector(".ph-frame");
  const urls = (el: El) => el.children.map((picture) => picture.children.map((c) => c.getAttribute("srcset") ?? c.getAttribute("src")).join(" "));
  return {
    shown: () => urls(frame),
    // Every picture asked for outside the frame that still has its URLs.
    ahead: () => created.flatMap(urls).filter((u) => u.trim()),
    loaded: () => film.listeners.load?.({}),
    step: (by: number) => film.listeners.click({ target: Object.assign(new El(), { dataset: { step: String(by) } }) }),
    leave: () => pick(menu.all["[data-view]"][1]),
  };
}

test("each photo that loads fetches the ones either side, by the URLs the frame will use", () => {
  const film = filmstrip(3);
  assert.deepEqual(film.shown(), ["/i/1.avif /i/1.jpg"], "the first frame offers its AVIF before manifest.json answers");
  assert.deepEqual(film.ahead(), [], "nothing competes with the photo on screen");
  film.loaded();
  assert.deepEqual(film.ahead(), ["/i/2.avif /i/2.jpg"]);
  film.step(1);
  assert.deepEqual(film.shown(), ["/i/2.avif /i/2.jpg"]);
  film.loaded();
  assert.deepEqual(film.ahead(), ["/i/3.avif /i/3.jpg", "/i/1.avif /i/1.jpg"]);
  film.step(1);
  film.loaded();
  assert.deepEqual(film.ahead(), ["/i/2.avif /i/2.jpg"], "the last photo has only one before it");
});

test("a step drops the neighbor it leaves behind and keeps the one it lands on", () => {
  const film = filmstrip(9);
  film.step(3);
  film.loaded();
  assert.deepEqual(film.ahead(), ["/i/5.avif /i/5.jpg", "/i/3.avif /i/3.jpg"]);
  film.step(1);
  assert.deepEqual(film.ahead(), ["/i/5.avif /i/5.jpg"]);
  film.step(1);
  assert.deepEqual(film.ahead(), [], "steps faster than the photos load queue nothing");
});

test("Save-Data and a photo that loads after leaving Filmstrip fetch no neighbors", () => {
  for (const [saveData, urls] of [
    [false, 1],
    [true, 0],
  ] as const) {
    const film = filmstrip(3, { saveData });
    film.loaded();
    assert.equal(film.ahead().length, urls, `saveData ${saveData}`);
  }
  const left = filmstrip(3);
  left.leave();
  left.loaded();
  assert.deepEqual(left.ahead(), []);
});
