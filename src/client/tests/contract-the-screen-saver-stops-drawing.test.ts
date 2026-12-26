// ── the pipes screen saver stops drawing and holds its picture ──────────────
// nav-pipes.ts redrew every pipe at the display's rate until input or a hidden
// tab, so a tab left open overnight spent 9% of a core on it (2026-12-26). It
// now holds the last picture after HOLD_AFTER_MS. These run the module against
// a fake page whose clock the test advances. They read the hold time off the
// run instead of naming it, so changing the constant changes nothing here.
import { afterEach } from "node:test";
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { startPipes } from "../nav-pipes.ts";

const HOUR_MS = 60 * 60 * 1000;
const FAKED = [
  "document",
  "HTMLElement",
  "matchMedia",
  "devicePixelRatio",
  "ResizeObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "addEventListener",
  "removeEventListener",
  "performance",
];
const real = FAKED.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
afterEach(() => {
  for (const [name, own] of real) {
    if (own) Object.defineProperty(globalThis, name, own);
    else Reflect.deleteProperty(globalThis, name);
  }
});

/** A page with one pending frame, a clock, and a count of finished draws. */
function fakePage(reducedMotion = false) {
  const page = { now: 0, draws: 0, frame: null as ((now: number) => void) | null, host: null as any, resized: () => {} };
  const density = new Set<() => void>();
  const keydown = new Set<(e: object) => void>();
  // Any other GL call answers with an object. draw() sets the viewport once per picture.
  const gl = new Proxy(
    { viewport: () => page.draws++, getExtension: () => ({ loseContext() {} }) },
    { get: (own, name) => Reflect.get(own, name) ?? (() => ({})) },
  );
  const element = () => ({
    style: {},
    clientWidth: 1280,
    clientHeight: 800,
    getContext: () => gl,
    setAttribute() {},
    addEventListener() {},
    appendChild() {},
    remove: () => (page.host = null),
  });
  const fakes: Record<(typeof FAKED)[number], unknown> = {
    document: { createElement: element, body: { appendChild: (el: unknown) => (page.host = el) } },
    HTMLElement: class {},
    matchMedia: () => ({
      matches: reducedMotion,
      addEventListener: (_type: string, listener: () => void) => density.add(listener),
      removeEventListener: (_type: string, listener: () => void) => density.delete(listener),
    }),
    devicePixelRatio: 1,
    ResizeObserver: class {
      constructor(callback: () => void) {
        page.resized = callback;
      }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: (now: number) => void) => ((page.frame = callback), 1),
    cancelAnimationFrame: () => (page.frame = null),
    addEventListener: (type: string, listener: (e: object) => void) => type === "keydown" && keydown.add(listener),
    removeEventListener: (_type: string, listener: (e: object) => void) => keydown.delete(listener),
    performance: { now: () => page.now },
  };
  for (const name of FAKED) Object.defineProperty(globalThis, name, { value: fakes[name], configurable: true, writable: true });
  return Object.assign(page, {
    /** Runs frames `every` ms apart until none is pending; returns the time spent. */
    animate(every: number): number {
      const from = page.now;
      while (page.frame) {
        page.now += every;
        assert.ok(page.now - from <= HOUR_MS, `still drawing after an hour of frames ${every} ms apart`);
        const callback = page.frame;
        page.frame = null;
        callback(page.now);
      }
      return page.now - from;
    },
    /** Moves the page to a screen of another density; returns how many listeners heard. */
    changeDensity(dpr: number): number {
      Object.defineProperty(globalThis, "devicePixelRatio", { value: dpr, configurable: true, writable: true });
      const heard = [...density];
      density.clear(); // the module registers with once: true
      heard.forEach((listener) => listener());
      return heard.length;
    },
    press: () => keydown.forEach((listener) => listener({ preventDefault() {}, stopPropagation() {} })),
  });
}

test("the saver holds after the same wall time at 60 fps and at 4 fps", () => {
  const held = [1000 / 60, 250].map((every) => {
    const page = fakePage();
    startPipes({});
    const time = page.animate(every);
    assert.ok(page.draws >= 100, `only ${page.draws} pictures drawn before the hold`);
    return time;
  });
  assert.ok(Math.abs(held[0] - held[1]) <= 250, `held after ${held[0]} ms at 60 fps and ${held[1]} ms at 4 fps`);
});

test("a held saver redraws once per resize or density change, wakes on a key, and starts the next one with the full time", () => {
  const page = fakePage();
  let exits = 0;
  startPipes({ onExit: () => exits++ });
  const first = page.animate(100);

  const drawn = page.draws;
  page.resized();
  assert.equal(page.draws, drawn, "an observer call at the same size draws nothing");
  page.host.clientWidth = 900;
  page.resized();
  assert.equal(page.draws, drawn + 1);
  assert.equal(page.changeDensity(2), 1);
  assert.equal(page.changeDensity(1), 1, "the first density change left nothing listening for the second");
  assert.equal(page.draws, drawn + 3);
  assert.equal(page.frame, null, "a redraw must not restart the loop");

  page.press();
  assert.equal(exits, 1);
  assert.equal(page.host, null, "the overlay outlived the key press");
  assert.equal(page.changeDensity(2), 0, "a dismissed saver still listens for density changes");

  startPipes({});
  assert.equal(page.animate(100), first);
});

test("reduced motion still draws one picture and asks for no frame", () => {
  const page = fakePage(true);
  startPipes({});
  assert.equal(page.draws, 1);
  assert.equal(page.frame, null);
});
