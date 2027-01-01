// Integration tests for the worker's request flow (src/index.ts). Rather than
// dispatching into the harness's workerd, we import the worker and call
// worker.fetch() directly in THIS process, so the globalThis.fetch stub
// intercepts its outbound calls. The calendar feed and Resend are both stubbed
// below. The KV binding, the ledger's Durable Object and the working-hours
// vars come from wrangler.test.toml through the harness (see harness.ts).
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, spyOn } from "bun:test";
import { bootCal, createExecutionContext, waitOnExecutionContext } from "./harness.ts";
import { routeFetch } from "../../tools/lib/fetch-routes.ts";
import worker from "../src/index.ts";
import { sign } from "../../src/worker/lib/sign.ts";
import { bookSlot, getBooking, listHeld } from "../src/booking.ts";
import { rescheduledPage } from "../src/templates.ts";
import type { CalEnv } from "./harness.ts";

const SECRET = "integration-signing-secret";

let cal: Awaited<ReturnType<typeof bootCal>>;

let env: CalEnv & { SIGNING_SECRET: string; RESEND_API_KEY: string; ICAL_URL: string };
// Booting the harness took over 5 s, bun's default, on a loaded CI runner on 2026-10-18.
beforeAll(async () => {
  cal = await bootCal();
  env = {
    ...cal.env,
    SIGNING_SECRET: SECRET,
    RESEND_API_KEY: "test-key",
    ICAL_URL: "https://calendar.test/availability.ics",
  };
}, 30_000);
afterAll(() => cal?.close());

const EMPTY_ICS = ["BEGIN:VCALENDAR", "VERSION:2.0", "END:VCALENDAR", ""].join("\r\n");

let mailCalls;
// Approval and /location each send TWO mails: the guest's invitation and
// the host's own PUBLISH copy. ctx.waitUntil orders neither, so these pick by
// attachment rather than by index.
const guestMail = () => mailCalls.find((m) => m.body.attachments?.[0]?.filename === "coffee.ics");
const hostMail = () => mailCalls.find((m) => m.body.attachments?.[0]?.filename === "coffee-host.ics");
let fetchRoutes: ReturnType<typeof routeFetch>;
beforeEach(async () => {
  // An empty booking pool per test; clearBookings in harness.ts says why.
  await cal.clearBookings();

  mailCalls = [];
  fetchRoutes = routeFetch({
    [env.ICAL_URL]: () =>
      new Response(EMPTY_ICS, {
        status: 200,
        headers: { "content-type": "text/calendar" },
      }),
    "https://api.resend.com/emails": async (request) => {
      mailCalls.push({ url: request.url, body: await request.json() });
      return new Response(JSON.stringify({ id: "m" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
});
afterEach(() => {
  fetchRoutes[Symbol.dispose]();
});

// dispatch a request through the worker and flush ctx.waitUntil (the emails)
async function dispatch(path, init: Record<string, any> = {}, envOverrides: Record<string, any> = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request("https://cal.aadhar.sh" + path, init), { ...env, ...envOverrides }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
async function postBook(fields, overrides: Record<string, any> = {}) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) form.set(k, String(v));
  return dispatch(
    "/book",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    },
    overrides,
  );
}

// COUNTER with a barrier after the ledger's `held` answer: each of the first
// `parties` requests to ask which slots are held waits there until all have
// asked. That forces the interleaving the race tests need, every request past
// the availability read before any reaches the ledger with its write. Left to
// the scheduler, one request sometimes finished before the other read, and CI
// saw [200, 409] on 2026-10-16 for the KV version of this barrier. Every call
// still reaches the real ledger in the harness's workerd.
function heldBeforeEitherWrites(parties = 2) {
  let arrived = 0;
  let release = () => {};
  const allRead = new Promise<void>((r) => {
    release = r;
  });
  const real = env.COUNTER;
  return {
    idFromName: (name) => real.idFromName(name),
    get(id) {
      const stub = real.get(id);
      return {
        fetch: async (url, init) => {
          const response = await stub.fetch(url, init);
          if (new URL(url).pathname === "/ledger/held" && arrived < parties) {
            if (++arrived === parties) release();
            await allRead;
          }
          return response;
        },
      };
    },
  };
}
// `Response.json()` is `Promise<unknown>` under bun's types (the pool's was
// `any`), and the one shape this suite reads back is /slots.

const slotsOf = async (res: Response): Promise<{ slots: { start: number; end: number }[] }> => (await res.json()) as any;
// pick a slot from the MIDDLE of the list, not slots[0]: the earliest slot sits
// on the now+MIN_NOTICE boundary and can roll off as the wall clock advances
// during a test, making assertions about it flaky. a mid-list slot is days out
// and stable across the test's runtime.
const firstSlot = async () => {
  const { slots } = await slotsOf(await dispatch("/slots"));
  return slots[Math.floor(slots.length / 2)];
};
const twoSlots = async () => {
  const { slots } = await slotsOf(await dispatch("/slots"));
  const mid = Math.floor(slots.length / 2);
  // A later day, so the day's own cap and the buffer can't refuse the move.
  const later = slots.find((s) => s.start > slots[mid].start + 36 * 3_600_000);
  if (!later) throw new Error("no open slot 36 hours after the middle one");
  return [slots[mid], later];
};
const statusOf = async (id) => (await getBooking(env, id))?.status;
// the host's approval email carries the only handle to the booking id (t=<id>):
// there's no pending index to scan, so tests read the id the same way
// the host does — off the signed link in the mail we just captured.
const lastBookingId = () => {
  // Both steps can miss, and both used to fail as a bare TypeError pointing at
  // the assertion rather than at the mail that never carried an approve link.
  const html = mailCalls.at(-1).body.html;
  const link = html.match(/href="([^"]*\/approve[^"]*)"/);
  if (!link) throw new Error("the last mail carried no approve link");
  const id = new URL(link[1]).searchParams.get("t");
  if (!id) throw new Error(`approve link carried no booking id: ${link[1]}`);
  return id;
};
// A request made a day more than PENDING_TTL_DAYS (wrangler.test.toml) ago, on
// an open slot. `created` is the clock the ledger's expiry reads, so this is
// the request route_book would have written 8 days back.
const lapsedBooking = async () => {
  const slot = await firstSlot();
  const answer = await bookSlot(env, { name: "Old", email: "old@x.dev", topic: "hi", created: Date.now() - 8 * 86_400_000, start: slot.start, end: slot.end });
  if (!answer.changed) throw new Error(`the ledger refused the lapsed booking: ${answer.why}`);
  return { id: answer.booking.id, slot };
};

describe("routing", () => {
  it("GET / renders the booking shell, its slots an island", async () => {
    const res = await dispatch("/coffee");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=30");
    const html = await res.text();
    expect(html).toContain('data-island="/coffee/slots.html"');
    expect(html).toContain('<link rel="preload" as="fetch" href="/coffee/slots.html" crossorigin>');
    expect(html).toContain('querySelectorAll("[data-island]")');
    // the shell carries no slot: the placeholder radios are disabled and nameless
    expect(html).not.toMatch(/<input[^>]*name="start"/);
    expect(html).toContain('<input type="radio" disabled>');
    // the no-script door, and a form the browser can validate
    expect(html).toContain('href="/coffee/pick"');
    expect(html).toMatch(/<form class="book" id="bookform" method="POST" action="\/coffee\/book">/);
    expect(html).not.toMatch(/<form[^>]*novalidate/);
    expect(html).not.toMatch(/<button[^>]*id="submit"[^>]*disabled/);
  });

  it("GET /slots.html is the island: radios bound to the form, marked, cached 30s", async () => {
    const res = await dispatch("/coffee/slots.html");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-island")).toBe("1");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=30");
    // a fragment runs no inline script, so its policy allows none
    expect(res.headers.get("content-security-policy")).toMatch(/script-src 'self';/);
    const html = await res.text();
    expect(html).not.toMatch(/<html|<head|<form/i);
    const { slots } = await slotsOf(await dispatch("/slots"));
    const radios = [...html.matchAll(/<input type="radio" name="start" value="(\d+)" form="bookform" required/g)];
    expect(radios.length).toBe(slots.length);
    expect(radios.map((m) => Number(m[1]))).toEqual(slots.map((s) => s.start));
  });

  it("GET /pick renders the slots inline, so the page books with no script", async () => {
    const res = await dispatch("/coffee/pick");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const html = await res.text();
    expect(html).not.toContain('data-island="');
    expect(html).toMatch(/<input type="radio" name="start" value="\d+" form="bookform" required/);
    expect(html).toContain('id="bookform"');
  });

  it("GET /slots returns a non-empty slots array", async () => {
    const res = await dispatch("/slots");
    expect(res.status).toBe(200);
    const { slots } = await slotsOf(res);
    expect(Array.isArray(slots)).toBe(true);
    expect(slots.length).toBeGreaterThan(0);
  });

  it("serves identically under the /coffee prefix (BASE_PATH detection)", async () => {
    expect((await dispatch("/coffee")).status).toBe(200);
    const res = await dispatch("/coffee/slots");
    expect(res.status).toBe(200);
    expect((await slotsOf(res)).slots.length).toBeGreaterThan(0);
  });

  it("unknown path → 404", async () => {
    expect((await dispatch("/nope")).status).toBe(404);
  });
});

describe("POST /book validation", () => {
  it("rejects missing fields with 400", async () => {
    expect((await postBook({ name: "", email: "a@b.co", topic: "hi", start: 123 })).status).toBe(400);
    expect((await postBook({ name: "A", email: "a@b.co", topic: "", start: 123 })).status).toBe(400);
  });

  // A JSON body that isn't an object used to throw on `payload.name` and answer
  // 500. Each one is an empty form: 400, with every required field flagged.
  it("refuses a JSON body that is not an object with the form's 400", async () => {
    const postJson = (body) => dispatch("/book", { method: "POST", headers: { "content-type": "application/json" }, body });
    for (const body of ["null", "[]", '"hi"', "7", "{"]) {
      const res = await postJson(body);
      expect([body, res.status]).toEqual([body, 400]);
      expect(await res.text()).toContain("add the name that should go on the invite.");
    }
    const named = await postJson(JSON.stringify({ name: "A", email: "a@b.co", topic: "" }));
    expect(named.status).toBe(400);
    const html = await named.text();
    expect(html).not.toContain("add the name that should go on the invite.");
    expect(html).toContain("add a sentence or two.");
  });

  it("rejects a malformed email with 400", async () => {
    expect((await postBook({ name: "A", email: "nope", topic: "hi", start: 123 })).status).toBe(400);
  });

  it("rejects a slot that isn't currently open with 409", async () => {
    expect((await postBook({ name: "A", email: "a@b.co", topic: "hi", start: 999 })).status).toBe(409);
  });

  // A refusal used to be a separate error page whose "try again" link reloaded
  // an empty form, so a typo in the email cost the topic paragraph too. It is
  // the booking page now, with what was typed still in it and each field at
  // fault marked invalid and pointed at its own message.
  /** The open tag of the control with this id (or the first radio for start). */
  const control = (html, id) =>
    (id === "start" ? html.match(/<input type="radio" name="start"[^>]*>/)?.[0] : html.match(new RegExp(`<(?:input|textarea)[^>]*\\bid="${id}"[^>]*>`))?.[0]) ??
    "";
  /** Each control that claims to be invalid, and the text of the message it names. */
  const invalidFields = (html) =>
    ["start", "name", "email", "topic"].flatMap((id) => {
      const tag = control(html, id);
      if (!/aria-invalid="true"/.test(tag)) return [];
      const ref = tag.match(/aria-describedby="([^"]+)"/)?.[1];
      const text = ref ? html.match(new RegExp(`<p class="field-error" id="${ref}">([^<]+)</p>`))?.[1] : undefined;
      return [{ id, text }];
    });

  it("a refused request comes back as the booking page with the typed values kept", async () => {
    const res = await postBook({ name: "Ada <Lovelace>", email: "nope", area: "Greenpoint", topic: 'engines & "looms"', start: 123 });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toMatch(/<form class="book" id="bookform"/);
    expect(html).not.toContain("← try again");
    expect(control(html, "name")).toContain('value="Ada &lt;Lovelace&gt;"');
    expect(control(html, "area")).toContain('value="Greenpoint"');
    expect(html).toContain(">engines &amp; &quot;looms&quot;</textarea>");
    expect(invalidFields(html)).toEqual([{ id: "email", text: "that email doesn&#39;t look right. it needs a name, an @ and a domain." }]);
    expect(control(html, "email")).toContain("autofocus");
    expect(control(html, "name")).not.toContain("aria-invalid");
  });

  it("marks every field at fault at once, each with its own message", async () => {
    const html = await (await postBook({ name: "", email: "", topic: "" })).text();
    expect(invalidFields(html).map((f) => f.id)).toEqual(["start", "name", "email", "topic"]);
    expect(invalidFields(html).every((f) => f.text)).toBe(true);
    expect(html).toContain("4 things to fix before this can send");
    // focus lands on the first, which is the slot list
    expect(control(html, "start")).toContain("autofocus");
    expect(control(html, "name")).not.toContain("autofocus");
  });

  it("a slot taken in the meantime is the slot list's error, with the rest kept", async () => {
    const res = await postBook({ name: "A", email: "a@b.co", topic: "hi", start: 999 });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(invalidFields(html)).toEqual([{ id: "start", text: "that slot was taken or expired. pick another one." }]);
    expect(control(html, "email")).toContain('value="a@b.co"');
  });

  it("a slot that is still open comes back checked when another field is refused", async () => {
    const page = await (await dispatch("/pick")).text();
    const start = page.match(/<input type="radio" name="start" value="(\d+)"/)?.[1];
    expect(start).toBeTruthy();
    const html = await (await postBook({ name: "A", email: "a@b.co", topic: "", start: Number(start) })).text();
    expect(html).toMatch(new RegExp(`<input type="radio" name="start" value="${start}"[^>]* checked`));
    expect(invalidFields(html).map((f) => f.id)).toEqual(["topic"]);
  });

  // The bug this closes: availability is READ, then the booking is WRITTEN. Two
  // requests arriving together both pass the read before either write lands, so
  // before any atomic owner both got a booking for one half hour and the host
  // was emailed twice. The ledger judges the slot again inside its one call.
  it("without the ledger bound, a booking is refused and nothing is written", async () => {
    const slot = await firstSlot();
    const res = await postBook({ name: "A", email: "a@a.co", topic: "one", start: slot.start }, { COUNTER: undefined });
    expect(res.status).toBe(503);
    expect(mailCalls).toHaveLength(0);
    expect(await listHeld(env)).toHaveLength(0);
  });

  it("exactly one of two simultaneous bookings for one slot wins", async () => {
    const slot = await firstSlot();
    // Both pass the availability read, so the ledger is what refuses one.
    const COUNTER = heldBeforeEitherWrites();
    const [a, b] = await Promise.all([
      postBook({ name: "A", email: "a@a.co", topic: "one", start: slot.start }, { COUNTER }),
      postBook({ name: "B", email: "b@b.co", topic: "two", start: slot.start }, { COUNTER }),
    ]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
    expect(mailCalls.length).toBe(1); // one approval request, not two
    expect(await listHeld(env)).toEqual([{ start: slot.start, end: slot.end }]);
  });

  // The same race on the daily cap, which no per-slot claim could see: the two
  // guests want different slots, so each passed the cap with the other unbooked.
  it("two simultaneous bookings on one day cannot pass a daily cap of one", async () => {
    const { slots } = await slotsOf(await dispatch("/slots"));
    const dayOf = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: env.HOST_TIMEZONE });
    const first = slots[Math.floor(slots.length / 2)];
    const second = slots.find((s) => s.start !== first.start && dayOf(s.start) === dayOf(first.start))!;
    const COUNTER = heldBeforeEitherWrites();
    const [a, b] = await Promise.all([
      postBook({ name: "A", email: "a@a.co", topic: "one", start: first.start }, { COUNTER, DAILY_LIMIT: "1" }),
      postBook({ name: "B", email: "b@b.co", topic: "two", start: second.start }, { COUNTER, DAILY_LIMIT: "1" }),
    ]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
    expect(await (a.status === 409 ? a : b).text()).toContain("that day just filled up. pick another.");
    expect(await listHeld(env)).toHaveLength(1);
  });

  it("a different slot is never blocked by a booking on its neighbour", async () => {
    const { slots } = await slotsOf(await dispatch("/slots"));
    const [a, b] = await Promise.all([
      postBook({ name: "A", email: "a@a.co", topic: "one", start: slots[2].start }),
      postBook({ name: "B", email: "b@b.co", topic: "two", start: slots[4].start }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
  });

  it("declining frees the slot, so it can be booked again", async () => {
    const slot = await firstSlot();
    const first = await postBook({ name: "A", email: "a@a.co", topic: "one", start: slot.start });
    expect(first.status).toBe(200);
    expect((await postBook({ name: "B", email: "b@b.co", topic: "two", start: slot.start })).status).toBe(409);

    const id = lastBookingId();
    const sig = await sign(`${id}|decline`, SECRET);
    expect((await dispatch(`/decline?t=${id}&sig=${sig}`)).status).toBe(200);

    const retry = await postBook({ name: "C", email: "c@c.co", topic: "three", start: slot.start });
    expect(retry.status).toBe(200);
  });

  it("honeypot: a filled 'website' field is accepted but creates no booking and sends no mail", async () => {
    const slot = await firstSlot();
    const res = await postBook({ name: "Bot", email: "b@b.co", topic: "spam", start: slot.start, website: "http://x" });
    expect(res.status).toBe(200);
    expect(await listHeld(env)).toHaveLength(0); // no slot held
    expect(mailCalls).toHaveLength(0);
  });
});

describe("booking with no script", () => {
  // What a browser with scripts off sends: it follows the noscript link to
  // /pick, checks one radio, fills the form and submits it. The radio sits
  // OUTSIDE the <form> and names it with form="bookform", so the POST is built
  // here from the page's own markup rather than from a slot the test already
  // knows, which is the property the old <button type="button"> list lacked.
  it("a radio from /pick posts as start and books that slot", async () => {
    const page = await (await dispatch("/coffee/pick")).text();
    const values = [...page.matchAll(/<input type="radio" name="start" value="(\d+)" form="bookform"/g)].map((m) => m[1]);
    expect(values.length).toBeGreaterThan(0);
    const start = values[Math.floor(values.length / 2)];
    const action = page.match(/<form class="book" id="bookform" method="POST" action="([^"]+)">/)?.[1];
    expect(action).toBe("/coffee/book");

    const form = new URLSearchParams({ start, name: "No Script", email: "ns@x.dev", area: "", topic: "hello", website: "" });
    const res = await dispatch(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Request sent");
    expect(await getBooking(env, lastBookingId())).toMatchObject({ name: "No Script", status: "pending", start: Number(start) });
    // and the island stops offering it
    const island = await (await dispatch("/coffee/slots.html")).text();
    expect(island).not.toContain(`value="${start}"`);
  });
});

describe("book → approve / decline lifecycle", () => {
  it("books, emails the host signed links, and holds the slot", async () => {
    const slot = await firstSlot();
    const res = await postBook({ name: "Dana", email: "dana@x.dev", topic: "workers chat", start: slot.start });
    expect(res.status).toBe(200);

    // approval email to the host, carrying the signed approve link
    expect(mailCalls).toHaveLength(1);
    expect(mailCalls[0].body.to).toEqual([env.HOST_EMAIL]);
    const id = lastBookingId();

    // the booking record is pending and its slot is held
    expect(await getBooking(env, id)).toMatchObject({ name: "Dana", status: "pending", start: slot.start });
    expect(await listHeld(env)).toContainEqual({ start: slot.start, end: slot.end });

    // the slot is no longer offered while the booking is pending
    const after = (await slotsOf(await dispatch("/slots"))).slots;
    expect(after.find((s) => s.start === slot.start)).toBeUndefined();
  });

  it("approving via the emailed link confirms it and sends the .ics invite", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Dana", email: "dana@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();
    mailCalls.length = 0;

    const sig = await sign(`${id}|approve`, SECRET);
    const res = await dispatch(`/approve?t=${id}&sig=${sig}`);
    expect(res.status).toBe(200);
    expect(await statusOf(id)).toBe("confirmed");
    // Two sends: an invitation to the guest, and the host's own copy of it.
    expect(mailCalls).toHaveLength(2);
    expect(guestMail().body.to).toEqual(["dana@x.dev"]);
    expect(icsOf(guestMail())).toContain("METHOD:REQUEST");
    // The host copy is a plain owned event rather than a second invitation,
    // which is what makes it editable on the host's calendar.
    expect(hostMail().body.to).toEqual(["coffee@aadhar.sh"]);
    expect(icsOf(hostMail())).toContain("METHOD:PUBLISH");
  });

  // Until 2027-01-01 each page said the mail went out before Resend answered.
  const REFUSED = new Error("connection refused");
  for (const [how, answer] of [
    ["answers 403", () => new Response("{}", { status: 403 })],
    ["refuses the connection", () => Promise.reject(REFUSED)],
  ] as const) {
    it(`every page says so when the mail service ${how}, and the booking still changes`, async () => {
      const [taken, moveTo] = await twoSlots();
      const first = await bookSlot(env, { name: "Ida", email: "ida@x.dev", topic: "hi", created: Date.now(), start: taken.start, end: taken.end });
      if (!first.changed) throw new Error(first.why);
      const id = first.booking.id;
      const logged = spyOn(console, "error").mockImplementation(() => {});
      fetchRoutes[Symbol.dispose]();
      fetchRoutes = routeFetch({ [env.ICAL_URL]: () => new Response(EMPTY_ICS), "https://api.resend.com/emails": answer });
      const signed = async (action: string, fields: Record<string, string> = {}) => {
        const params = new URLSearchParams({ t: id, sig: await sign(`${id}|${action}`, SECRET), ...fields });
        if (action === "approve" || action === "decline") return dispatch(`/${action}?${params}`);
        return dispatch(`/${action}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: params.toString() });
      };
      const TOLD = `but the mail to <a href="mailto:ida@x.dev">ida@x.dev</a> failed, so they may not know yet.`;
      try {
        for (const [action, fields, news] of [
          ["approve", {}, "it's confirmed"],
          ["location", { location: "Sey Coffee" }, "the new spot is saved"],
          ["reschedule", { start: String(moveTo.start) }, "the new time is saved and the old slot is open again"],
          ["cancel", {}, "it's cancelled and the slot is open again"],
        ] as const) {
          const res = await signed(action, fields);
          expect(res.status).toBe(200);
          expect(await res.text()).toContain(`${news}, ${TOLD}`);
        }
        expect(await getBooking(env, id)).toMatchObject({ status: "cancelled", location: "Sey Coffee", start: moveTo.start });

        const asked = await postBook({ name: "Jo", email: "jo@x.dev", topic: "hi", start: taken.start });
        expect(asked.status).toBe(200);
        expect(await asked.text()).toContain(`write to <a href="mailto:${env.HOST_EMAIL}">${env.HOST_EMAIL}</a> so it gets seen`);
        expect(await listHeld(env)).toContainEqual({ start: taken.start, end: taken.end });
        expect(logged.mock.calls.filter(([line]) => line === `coffee: mail for booking ${id} failed`)).toHaveLength(4);
      } finally {
        logged.mockRestore();
      }
    });
  }

  it("a double-submitted move promises a mail only while the booking is pending", () => {
    const at = { start: Date.parse("2027-01-12T16:00:00Z"), end: Date.parse("2027-01-12T16:30:00Z") };
    expect(rescheduledPage({ ...at, status: "confirmed" }, env, "none")).toContain("it was already at this time, so nothing was mailed.");
    expect(rescheduledPage({ ...at, status: "pending" }, env, "none")).toContain("it goes out with the invite when you approve this booking.");
  });

  it("a failed decline note is reported too", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Kay", email: "kay@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();
    const logged = spyOn(console, "error").mockImplementation(() => {});
    fetchRoutes[Symbol.dispose]();
    fetchRoutes = routeFetch({ [env.ICAL_URL]: () => new Response(EMPTY_ICS), "https://api.resend.com/emails": () => new Response("{}", { status: 403 }) });
    const page = await (await dispatch(`/decline?t=${id}&sig=${await sign(`${id}|decline`, SECRET)}`)).text();
    logged.mockRestore();
    expect(page).toContain("it's declined and the slot is free again, but the mail to");
    expect(await statusOf(id)).toBe("declined");
  });

  it("a lost host copy is logged, and the page still says the guest was told", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Lu", email: "lu@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();
    const logged = spyOn(console, "error").mockImplementation(() => {});
    fetchRoutes[Symbol.dispose]();
    fetchRoutes = routeFetch({
      [env.ICAL_URL]: () => new Response(EMPTY_ICS),
      "https://api.resend.com/emails": async (request) => {
        const body = await request.json<{ attachments: { filename: string }[] }>();
        return body.attachments[0].filename === "coffee-host.ics" ? new Response("{}", { status: 403 }) : Response.json({ id: "m" });
      },
    });
    const page = await (await dispatch(`/approve?t=${id}&sig=${await sign(`${id}|approve`, SECRET)}`)).text();
    const lines = logged.mock.calls.map(([line]) => line);
    logged.mockRestore();
    expect(page).toContain("invite sent to the requester");
    expect(lines).toContain(`coffee: the host's copy for booking ${id} failed`);
  });

  // ── /location ────────────────────────────────────────────────────────
  //
  // The venue is a SECOND axis from the status, and these pin both directions
  // of that: set it before approval and it rides the invite silently, set it
  // after and it rewrites the entry the guest already holds.
  // Decode as UTF-8 bytes directly so an accented venue ("Devoción") never
  // round-trips through latin-1 mojibake. email.test.ts keeps the same helper.
  const utf8 = new TextDecoder();
  const icsOf = (call) => utf8.decode(Uint8Array.fromBase64(call.body.attachments[0].content));
  const locSig = (id) => sign(`${id}|location`, SECRET);
  const postLoc = async (id, sig, location) =>
    dispatch("/location", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: id, sig, location }).toString(),
    });

  it("a location set BEFORE approval mails nothing and rides out on the invite", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Fin", email: "fin@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();
    mailCalls.length = 0;

    const res = await postLoc(id, await locSig(id), "Devoción, 25 E 20th St");
    expect(res.status).toBe(200);
    expect(mailCalls).toHaveLength(0); // nothing to update yet

    await dispatch(`/approve?t=${id}&sig=${await sign(`${id}|approve`, SECRET)}`);
    const ics = icsOf(mailCalls.at(-1));
    expect(ics).toContain("LOCATION:Devoción\\, 25 E 20th St");
    expect(ics).toContain("SEQUENCE:0"); // first invite, never a bump
  });

  it("a location set AFTER approval sends an in-place update at a higher SEQUENCE", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Gus", email: "gus@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();
    await dispatch(`/approve?t=${id}&sig=${await sign(`${id}|approve`, SECRET)}`);
    const invite = icsOf(guestMail());
    const hostInvite = icsOf(hostMail());
    mailCalls.length = 0;

    const res = await postLoc(id, await locSig(id), "Sey Coffee");
    expect(res.status).toBe(200);
    expect(mailCalls).toHaveLength(2);
    const { body } = guestMail();
    expect(body.to).toEqual(["gus@x.dev"]);
    expect(body.subject).toContain("updated:");
    expect(body.html).toContain("is unchanged, and the spot is");
    const update = icsOf(guestMail());
    // same UID as the invite, so a client rewrites rather than adds …
    const uid = (t) => t.match(/UID:(.+)/)[1];
    expect(uid(update)).toBe(uid(invite));
    // … and a higher SEQUENCE, which is what makes it apply at all.
    expect(update).toContain("SEQUENCE:1");
    expect(update).toContain("LOCATION:Sey Coffee");

    // The host's copy moves the same way, on its OWN uid: re-adding rewrites
    // the entry they already own rather than leaving a stale one beside it.
    const hostUpdate = icsOf(hostMail());
    expect(uid(hostUpdate)).toBe(uid(hostInvite));
    expect(uid(hostUpdate)).not.toBe(uid(update));
    expect(hostUpdate).toContain("SEQUENCE:1");
    expect(hostUpdate).toContain("LOCATION:Sey Coffee");
    expect(hostMail().body.subject).toContain("updated");
  });

  it("refuses a forged signature, a declined booking, and an empty place", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Hana", email: "hana@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();

    expect((await postLoc(id, "forged", "anywhere")).status).toBe(401);
    expect((await postLoc(id, await locSig(id), "   ")).status).toBe(400);

    await dispatch(`/decline?t=${id}&sig=${await sign(`${id}|decline`, SECRET)}`);
    // a declined booking has no calendar entry to place, and the GET agrees
    // with the POST so the form never renders on something it can't save.
    expect((await postLoc(id, await locSig(id), "Sey Coffee")).status).toBe(409);
    expect((await dispatch(`/location?t=${id}&sig=${await locSig(id)}`)).status).toBe(409);
  });

  it("carries the requester's NYC area into the approval mail and the invite", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Iris", email: "iris@x.dev", topic: "hi", area: "Bushwick", start: slot.start });
    const id = lastBookingId();
    expect(mailCalls.at(-1).body.html).toContain("Bushwick");

    await dispatch(`/approve?t=${id}&sig=${await sign(`${id}|approve`, SECRET)}`);
    expect(icsOf(mailCalls.at(-1))).toContain("they're around: Bushwick");
  });

  it("declining frees the slot again and sends a decline note (no invite)", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Eve", email: "eve@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();
    mailCalls.length = 0;

    const sig = await sign(`${id}|decline`, SECRET);
    const res = await dispatch(`/decline?t=${id}&sig=${sig}`);
    expect(res.status).toBe(200);
    expect(await statusOf(id)).toBe("declined");
    expect(mailCalls).toHaveLength(1);
    expect(mailCalls[0].body.attachments).toBeUndefined();

    const after = (await slotsOf(await dispatch("/slots"))).slots;
    expect(after.find((s) => s.start === slot.start)).toBeDefined();
  });

  // A link that loses the race renders the status it finds. These pages used
  // to take one `already` boolean, so approving an expired request said
  // "you've already approved this booking".
  it("a late approve or decline renders the booking's real status", async () => {
    const headline = async (path) => (await (await dispatch(path)).text()).match(/<h1>([^<]*)<\/h1>/)?.[1];
    const fresh = async () => {
      await postBook({ name: "Lee", email: "lee@x.dev", topic: "hi", start: (await firstSlot()).start });
      const id = lastBookingId();
      return {
        id,
        approve: `/approve?t=${id}&sig=${await sign(`${id}|approve`, SECRET)}`,
        decline: `/decline?t=${id}&sig=${await sign(`${id}|decline`, SECRET)}`,
      };
    };

    const { id: lapsedId } = await lapsedBooking();
    const expired = {
      approve: `/approve?t=${lapsedId}&sig=${await sign(`${lapsedId}|approve`, SECRET)}`,
      decline: `/decline?t=${lapsedId}&sig=${await sign(`${lapsedId}|decline`, SECRET)}`,
    };
    expect(await headline(expired.approve)).toBe("Expired");
    expect(await headline(expired.decline)).toBe("Expired");

    const declined = await fresh();
    await dispatch(declined.decline);
    expect(await headline(declined.approve)).toBe("Already declined");
    expect(await headline(declined.decline)).toBe("Already declined");

    const confirmed = await fresh();
    await dispatch(confirmed.approve);
    expect(await headline(confirmed.approve)).toBe("Already confirmed");
    expect(await headline(confirmed.decline)).toBe("Already confirmed");

    // Each signature grants its one action. The approve link may hand back the
    // manage links; a decline link must not mint a cancel capability.
    const manageLinks = (html) => [...html.matchAll(/href="[^"]*\/(cancel|reschedule|location)\?/g)].map((m) => m[1]);
    expect(manageLinks(await (await dispatch(confirmed.approve)).text())).toEqual(["location", "reschedule", "cancel"]);
    expect(manageLinks(await (await dispatch(confirmed.decline)).text())).toEqual([]);
  });

  it("rejects an approve link with a bad signature (401)", async () => {
    expect((await dispatch("/approve?t=anything&sig=forged")).status).toBe(401);
  });

  it("a validly-signed link for an unknown id → 404", async () => {
    const sig = await sign("ghost|approve", SECRET);
    expect((await dispatch(`/approve?t=ghost&sig=${sig}`)).status).toBe(404);
  });

  // ── /reschedule and /cancel ──────────────────────────────────────────
  //
  // The third and fourth axes of the signed host surface. Both are POST-applied
  // like /location, which keeps them off the GET-shaped-write lists in the root
  // Worker's preview and early-data guards, and keeps a link-prefetching mail
  // client from calling off a coffee by looking at it.
  const sigFor = (id, action) => sign(`${id}|${action}`, SECRET);
  const postForm = (path, fields, overrides: Record<string, any> = {}) =>
    dispatch(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      },
      overrides,
    );

  // Narrowing AND a precondition. `find` gives `T | undefined`, which the cal
  // test program refuses at zero errors, and a reschedule test that ran against
  // an undefined slot would pass its assertions for the wrong reason.
  const otherOpenSlot = async (notStart) => {
    const open = (await slotsOf(await dispatch("/slots"))).slots;
    const target = open.find((s) => s.start !== notStart);
    if (!target) throw new Error("no second open slot to move onto");
    return target;
  };

  const confirmedBooking = async (who = "Rae") => {
    const slot = await firstSlot();
    await postBook({ name: who, email: `${who.toLowerCase()}@x.dev`, topic: "hi", start: slot.start });
    const id = lastBookingId();
    await dispatch(`/approve?t=${id}&sig=${await sigFor(id, "approve")}`);
    mailCalls.length = 0;
    return { id, slot };
  };

  it("moves a confirmed booking, frees the old slot and takes the new one", async () => {
    const { id, slot } = await confirmedBooking("Rae");
    const target = await otherOpenSlot(slot.start);

    const res = await postForm("/reschedule", { t: id, sig: await sigFor(id, "reschedule"), start: String(target.start) });
    expect(res.status).toBe(200);

    const after = (await slotsOf(await dispatch("/slots"))).slots;
    // the vacated slot comes back …
    expect(after.find((s) => s.start === slot.start)).toBeDefined();
    // … and the one it moved onto is held, so nobody else can take it.
    expect(after.find((s) => s.start === target.start)).toBeUndefined();
  });

  it("sends the guest an in-place update at the new time, and the host their own copy", async () => {
    const { id, slot } = await confirmedBooking("Ash");
    const target = await otherOpenSlot(slot.start);
    await postForm("/reschedule", { t: id, sig: await sigFor(id, "reschedule"), start: String(target.start) });

    expect(mailCalls).toHaveLength(2);
    const update = icsOf(guestMail());
    expect(guestMail().body.to).toEqual(["ash@x.dev"]);
    expect(update).toContain("METHOD:REQUEST");
    // Same UID at a higher SEQUENCE is what makes a client MOVE the entry
    // rather than add a second one at the new time.
    expect(update).toContain(`UID:${id}@cal.aadhar.sh`);
    expect(update).toContain("SEQUENCE:1");
    const fmt = (ms) =>
      new Date(ms)
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}/, "");
    expect(update).toContain(`DTSTART:${fmt(target.start)}`);
    expect(icsOf(hostMail())).toContain(`DTSTART:${fmt(target.start)}`);
    // The words have to say it moved: the .ics rewrites the entry silently.
    expect(guestMail().body.subject).toStartWith("moved: ");
    expect(guestMail().body.html).toContain("the coffee moved to <strong>");
    expect(guestMail().body.html).not.toContain("is unchanged");
    expect(hostMail().body.subject).toBe(`moved: Ash, ${hostMail().body.subject.split(", ").slice(1).join(", ")}`);
    expect(hostMail().body.html).toContain(", moved.</p>");
  });

  it("refuses a slot that is not open, and changes nothing", async () => {
    const { id, slot } = await confirmedBooking("Kit");
    // Its OWN slot is held by this booking, so it is never on offer: asking for
    // it back is the same refusal as asking for somebody else's.
    const res = await postForm("/reschedule", { t: id, sig: await sigFor(id, "reschedule"), start: String(slot.start) });
    expect(res.status).toBe(409);
    expect(mailCalls).toHaveLength(0);
    expect(await statusOf(id)).toBe("confirmed");
  });

  it("cancels a confirmed booking: withdraws the guest's entry and frees the slot", async () => {
    const { id, slot } = await confirmedBooking("Wren");

    const form = await dispatch(`/cancel?t=${id}&sig=${await sigFor(id, "cancel")}`);
    expect(form.status).toBe(200);
    // The GET is a confirm step and must change NOTHING on its own.
    expect(await statusOf(id)).toBe("confirmed");
    expect(mailCalls).toHaveLength(0);

    const res = await postForm("/cancel", { t: id, sig: await sigFor(id, "cancel") });
    expect(res.status).toBe(200);
    expect(await statusOf(id)).toBe("cancelled");

    const after = (await slotsOf(await dispatch("/slots"))).slots;
    expect(after.find((s) => s.start === slot.start)).toBeDefined();

    expect(mailCalls).toHaveLength(2);
    const withdrawal = icsOf(guestMail());
    expect(withdrawal).toContain("METHOD:CANCEL");
    expect(withdrawal).toContain("STATUS:CANCELLED");
    expect(withdrawal).toContain(`UID:${id}@cal.aadhar.sh`);
    expect(withdrawal).toContain("SEQUENCE:1");
    expect(icsOf(hostMail())).toContain(`UID:${id}-host@cal.aadhar.sh`);
  });

  it("will not cancel a booking that was never confirmed (409, and /decline is the route)", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Nell", email: "nell@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();
    mailCalls.length = 0;
    const res = await postForm("/cancel", { t: id, sig: await sigFor(id, "cancel") });
    expect(res.status).toBe(409);
    expect(await statusOf(id)).toBe("pending");
    expect(mailCalls).toHaveLength(0);
  });

  // A slot is held only by the live booking that sits on it (ledger.ts holds),
  // so freeing one is the same write as the status or slot change, and these
  // book against what the ledger decides rather than what /slots last drew.
  describe("slots follow the booking", () => {
    const claimedBooking = async (who) => {
      const slot = await firstSlot();
      expect((await postBook({ name: who, email: `${who.toLowerCase()}@x.dev`, topic: "hi", start: slot.start })).status).toBe(200);
      const id = lastBookingId();
      await dispatch(`/approve?t=${id}&sig=${await sigFor(id, "approve")}`);
      return { id, slot };
    };
    const racer = (slot) => bookSlot(env, { name: "Racer", email: "r@x.dev", topic: "hi", created: Date.now(), start: slot.start, end: slot.end });

    it("cancelling frees the slot, so it can be booked again", async () => {
      const { id, slot } = await claimedBooking("Juno");
      expect((await postForm("/cancel", { t: id, sig: await sigFor(id, "cancel") })).status).toBe(200);

      const next = await postBook({ name: "Lee", email: "lee@x.dev", topic: "hi", start: slot.start });
      expect(next.status).toBe(200);
    });

    it("rescheduling frees the old slot, so it can be booked again", async () => {
      const { id, slot } = await claimedBooking("Pax");
      const target = await otherOpenSlot(slot.start);
      expect((await postForm("/reschedule", { t: id, sig: await sigFor(id, "reschedule"), start: String(target.start) })).status).toBe(200);

      const next = await postBook({ name: "Lee", email: "lee@x.dev", topic: "hi", start: slot.start });
      expect(next.status).toBe(200);
    });

    it("rescheduling takes the new slot, so a racing booking cannot", async () => {
      const { id, slot } = await claimedBooking("Rue");
      const target = await otherOpenSlot(slot.start);
      expect((await postForm("/reschedule", { t: id, sig: await sigFor(id, "reschedule"), start: String(target.start) })).status).toBe(200);

      // A /book that read /slots before the move goes straight to the ledger.
      expect(await racer(target)).toEqual({ changed: false, why: "taken", booking: null });
      expect((await racer(slot)).changed).toBe(true);
    });

    it("refuses to move onto a slot another booking holds, and changes nothing", async () => {
      const { id, slot } = await claimedBooking("Ivo");
      const target = await otherOpenSlot(slot.start);
      expect((await racer(target)).changed).toBe(true);
      mailCalls.length = 0;

      const res = await postForm("/reschedule", { t: id, sig: await sigFor(id, "reschedule"), start: String(target.start) });
      expect(res.status).toBe(409);
      expect((await getBooking(env, id))?.start).toBe(slot.start);
      expect(mailCalls).toHaveLength(0);
      expect((await listHeld(env)).map((h) => h.start).sort((x, y) => x - y)).toEqual([slot.start, target.start].sort((x, y) => x - y));
    });

    // Before the ledger, the second submit read the record after the first had
    // moved it, took the new slot for its "old" one and released it: a confirmed
    // coffee holding nothing (cal/model/README.md, finding 4).
    it("a double-submitted reschedule moves the coffee once and keeps its new slot", async () => {
      const { id, slot } = await claimedBooking("Sol");
      const target = await otherOpenSlot(slot.start);
      mailCalls.length = 0;
      const sig = await sigFor(id, "reschedule");
      // Both submits pass the open-slot read before either reaches the ledger.
      const COUNTER = heldBeforeEitherWrites();
      const move = () => postForm("/reschedule", { t: id, sig, start: String(target.start) }, { COUNTER });
      const [a, b] = await Promise.all([move(), move()]);

      expect([a.status, b.status]).toEqual([200, 200]);
      expect(await getBooking(env, id)).toMatchObject({ start: target.start, sequence: 1 });
      expect(await listHeld(env)).toEqual([{ start: target.start, end: target.end }]);
      expect(mailCalls.filter((m) => m.body.attachments?.[0]?.filename === "coffee.ics")).toHaveLength(1);
      expect((await racer(slot)).changed).toBe(true);
    });
  });

  it("acts on a cancelled booking no further, on any of the three surfaces", async () => {
    const { id } = await confirmedBooking("Ora");
    await postForm("/cancel", { t: id, sig: await sigFor(id, "cancel") });
    mailCalls.length = 0;
    for (const action of ["location", "reschedule", "cancel"]) {
      const res = await dispatch(`/${action}?t=${id}&sig=${await sigFor(id, action)}`);
      expect(res.status).toBe(409);
    }
    expect(mailCalls).toHaveLength(0);
  });

  // The signature is scoped per action, so the link that names a cafe cannot be
  // replayed to call the coffee off.
  it("will not accept one action's signature for another", async () => {
    const { id } = await confirmedBooking("Pip");
    const locSignature = await sigFor(id, "location");
    expect((await postForm("/cancel", { t: id, sig: locSignature })).status).toBe(401);
    expect((await postForm("/reschedule", { t: id, sig: locSignature, start: "1" })).status).toBe(401);
    expect(await statusOf(id)).toBe("confirmed");
  });

  it("re-approving an already-confirmed booking is idempotent — no duplicate invite", async () => {
    const slot = await firstSlot();
    await postBook({ name: "Sam", email: "sam@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();
    const sig = await sign(`${id}|approve`, SECRET);
    await dispatch(`/approve?t=${id}&sig=${sig}`); // first approve → invite
    mailCalls.length = 0;
    const res = await dispatch(`/approve?t=${id}&sig=${sig}`); // second
    expect(res.status).toBe(200);
    expect(mailCalls).toHaveLength(0);
  });
});

// Two decisions on one pending booking. Each route is one ledger call, so there
// is no gap between a read and a write left to aim a request into: these fire
// both at once through the real Durable Object and check that exactly one won,
// then pin each order on its own so both branches are asserted literally.
describe("status transitions that race", () => {
  // subjects from email.ts: the invite is "confirmed: …", the decline "re: …"
  const sent = (prefix: string) => mailCalls.filter((m) => m.body.subject.startsWith(prefix)).length;
  async function pendingBooking() {
    const slot = await firstSlot();
    await postBook({ name: "Dana", email: "dana@x.dev", topic: "hi", start: slot.start });
    const id = lastBookingId();
    mailCalls.length = 0;
    const link = async (action: "approve" | "decline") => `/${action}?t=${id}&sig=${await sign(`${id}|${action}`, SECRET)}`;
    return { id, slot, approve: await link("approve"), decline: await link("decline") };
  }

  // Before the ledger, both could read pending inside setStatus and both write:
  // an invite AND a decline went out, and the decline freed the slot under the
  // confirmed coffee (cal/model/README.md, finding 1).
  it("an approve and a decline fired together: one wins, and the mail and the slot agree with it", async () => {
    const { id, slot, approve, decline } = await pendingBooking();
    await Promise.all([dispatch(approve), dispatch(decline)]);
    const status = await statusOf(id);
    expect([sent("confirmed:"), sent("re:")]).toEqual(status === "confirmed" ? [1, 0] : [0, 1]);
    expect(await listHeld(env)).toEqual(status === "confirmed" ? [{ start: slot.start, end: slot.end }] : []);
    expect(status).toBeOneOf(["confirmed", "declined"]);
  });

  it("a decline after an approve sends no decline and keeps the slot", async () => {
    const { id, slot, approve, decline } = await pendingBooking();
    await dispatch(approve);
    await dispatch(decline);
    expect(await statusOf(id)).toBe("confirmed");
    expect([sent("confirmed:"), sent("re:")]).toEqual([1, 0]);
    expect(await listHeld(env)).toEqual([{ start: slot.start, end: slot.end }]);
  });

  it("an approve after a decline sends no invite and leaves the slot free", async () => {
    const { id, approve, decline } = await pendingBooking();
    await dispatch(decline);
    await dispatch(approve);
    expect(await statusOf(id)).toBe("declined");
    expect([sent("confirmed:"), sent("re:")]).toEqual([0, 1]);
    expect(await listHeld(env)).toEqual([]);
  });

  // Expiry is derived on read (ledger.ts current), so there is no expiry step
  // left to race an approve or to leak a slot on a retry (finding 2). A request
  // past its window reads as expired to every route, and nothing moves it.
  it("a request past its window reads as expired: approve and decline both refuse it, and its slot is free", async () => {
    const { id, slot } = await lapsedBooking();
    const link = async (action: string) => `/${action}?t=${id}&sig=${await sign(`${id}|${action}`, SECRET)}`;
    expect(await statusOf(id)).toBe("expired");
    expect((await dispatch(await link("approve"))).status).toBe(200);
    expect((await dispatch(await link("decline"))).status).toBe(200);
    expect((await dispatch(await link("location"))).status).toBe(409);
    expect(await statusOf(id)).toBe("expired");
    expect([sent("confirmed:"), sent("re:")]).toEqual([0, 0]);
    expect(await listHeld(env)).toEqual([]);
    expect((await postBook({ name: "Eve", email: "eve@x.dev", topic: "yo", start: slot.start })).status).toBe(200);
  });

  // The control for the test above: the same booking made today is pending,
  // holds its slot, and the same approve link confirms it.
  it("a request inside its window is still pending and approvable", async () => {
    const { id, slot, approve } = await pendingBooking();
    expect(await statusOf(id)).toBe("pending");
    expect(await listHeld(env)).toEqual([{ start: slot.start, end: slot.end }]);
    await dispatch(approve);
    expect(await statusOf(id)).toBe("confirmed");
    expect(sent("confirmed:")).toBe(1);
  });

  it("a double-clicked approve sends one invite", async () => {
    const { id, approve } = await pendingBooking();
    await Promise.all([dispatch(approve), dispatch(approve)]);
    expect(await statusOf(id)).toBe("confirmed");
    expect(sent("confirmed:")).toBe(1);
  });
});
