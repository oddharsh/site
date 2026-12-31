// cal/src/email.ts: Resend payloads + .ics invite generation. These functions call
// the global fetch (Resend's REST API), so we stub globalThis.fetch and inspect
// what would have been sent. The module is imported straight into this process,
// so the stub applies: no harness, no network.
//
// Also pins the two unicode-safety fixes:
//   - the .ics attachment is UTF-8→base64 (plain btoa throws on emoji/accents)
//   - DESCRIPTION newlines are single ICS escapes, not double-escaped literals
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { guestMail, hostCopy, sendApprovalRequest, sendDecline } from "../src/email.ts";
import { routeFetch } from "../../tools/lib/fetch-routes.ts";

const env = {
  HOST_TIMEZONE: "America/New_York",
  HOST_NAME: "aadharsh",
  HOST_EMAIL: "coffee@aadhar.sh",
  EVENT_TITLE: "coffee with aadharsh",
  RESEND_API_KEY: "test-resend-key",
};

const booking = {
  id: "abc123def456",
  name: "Jordan Lee",
  email: "jordan@example.com",
  topic: "chat about workers",
  start: Date.UTC(2026, 4, 14, 19, 0, 0), // 2026-05-14 19:00Z
  end: Date.UTC(2026, 4, 14, 19, 30, 0),
};

// decode a UTF-8 base64 string (the .ics attachment) back to text
const DECODER = new TextDecoder();
const b64ToUtf8 = (b64: string) => DECODER.decode(Uint8Array.fromBase64(b64));

let calls;
let fetchRoutes: ReturnType<typeof routeFetch>;
beforeEach(() => {
  calls = [];
  fetchRoutes = routeFetch({
    "https://api.resend.com/emails": async (request) => {
      calls.push({ url: request.url, request, body: await request.json() });
      return new Response(JSON.stringify({ id: "resend-msg-id" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
});
afterEach(() => fetchRoutes[Symbol.dispose]());

describe("sendApprovalRequest → Resend", () => {
  it("POSTs to Resend with auth, host recipient, and reply-to the requester", async () => {
    const res = await sendApprovalRequest(env, booking, "https://c/approve?t=1&sig=A", "https://c/decline?t=1&sig=B");
    expect(calls).toHaveLength(1);
    const { url, request, body } = calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    expect(request.headers.get("authorization")).toBe("Bearer test-resend-key");
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(body.to).toEqual(["coffee@aadhar.sh"]);
    expect(body.reply_to).toBe("jordan@example.com"); // hit Reply → goes to requester
    expect(body.html).toContain("https://c/approve?t=1&sig=A");
    expect(body.html).toContain("https://c/decline?t=1&sig=B");
    expect(body.html).toContain("chat about workers");
    expect(res).toEqual({ id: "resend-msg-id" });
  });

  // The searchability contract, and both halves are load-bearing. Gmail exposes
  // List-Id as the `list:` operator, which is the one query that returns booking
  // requests without also returning the DMARC aggregate reports that share
  // coffee@aadhar.sh. The subject has to carry the WORD, because an emoji plus a
  // name plus a date is three things none of which anyone searches for.
  it("carries List-Id and a subject the word `coffee` can find", async () => {
    await sendApprovalRequest(env, booking, "u1", "u2");
    const { body } = calls[0];
    expect(body.headers["List-Id"]).toBe("coffee bookings <coffee.aadhar.sh>");
    expect(body.headers["X-Coffee-Booking"]).toBe("abc123def456");
    expect(body.subject).toContain("coffee request");
    expect(body.subject).toContain("Jordan Lee");
  });

  it("escapes attacker-controlled name/topic (no HTML injection into the host's inbox)", async () => {
    await sendApprovalRequest(env, { ...booking, name: "<script>x</script>", topic: "a & b < c" }, "u1", "u2");
    const { body } = calls[0];
    expect(body.html).not.toContain("<script>x</script>");
    expect(body.html).toContain("&lt;script&gt;");
    expect(body.html).toContain("a &amp; b &lt; c");
  });
});

describe("guestMail cancelled → withdrawing the guest's entry", () => {
  const icsOf = () => b64ToUtf8(calls[0].body.attachments[0].content);
  const cancelled = { ...booking, sequence: 1 };

  it("is a CANCEL at a higher SEQUENCE on the guest's own UID", async () => {
    await guestMail(env, cancelled, "cancelled");
    const ics = icsOf();
    expect(ics).toContain("METHOD:CANCEL");
    expect(ics).toContain("STATUS:CANCELLED");
    // The three together are what make a client REMOVE the entry: the same UID
    // it holds, a sequence that supersedes what it holds, and the method that
    // says withdraw. Drop any one and the coffee stays on their calendar.
    expect(ics).toContain("UID:abc123def456@cal.aadhar.sh");
    expect(ics).toContain("SEQUENCE:1");
    expect(calls[0].body.attachments[0].content_type).toContain("method=CANCEL");
  });

  it("stops asking for an RSVP, and still names the organizer", async () => {
    await guestMail(env, cancelled, "cancelled");
    const ics = icsOf();
    expect(ics).toContain("ATTENDEE;CN=Jordan Lee;RSVP=FALSE:mailto:jordan@example.com");
    expect(ics).toContain("ORGANIZER;CN=aadharsh:mailto:coffee@aadhar.sh");
  });

  it("goes to the guest, cc's the host, and says cancelled in the subject", async () => {
    await guestMail(env, cancelled, "cancelled");
    const { body } = calls[0];
    expect(body.to).toEqual(["jordan@example.com"]);
    expect(body.cc).toEqual(["coffee@aadhar.sh"]);
    expect(body.subject).toContain("cancelled:");
  });

  it("the host's copy withdraws on the HOST uid, not the guest's", async () => {
    await hostCopy(env, cancelled, "cancelled");
    const ics = icsOf();
    expect(ics).toContain("METHOD:CANCEL");
    expect(ics).toContain("UID:abc123def456-host@cal.aadhar.sh");
    expect(ics).not.toContain("ATTENDEE");
    // Best-effort against an event the host owns, so the mail has to say so.
    expect(calls[0].body.html).toContain("delete it");
  });
});

describe("hostCopy → the host's own PUBLISH event", () => {
  const icsOf = () => b64ToUtf8(calls[0].body.attachments[0].content);

  // The whole point of this mail. A REQUEST would auto-import and arrive as an
  // event the host cannot move, rename or re-guest, because Google Calendar
  // grants edit rights to the organizer alone. PUBLISH costs one click and
  // hands over ownership, so these three assertions are the feature.
  it("is PUBLISH, and carries neither ORGANIZER nor ATTENDEE", async () => {
    await hostCopy(env, booking, "confirmed");
    const ics = icsOf();
    expect(ics).toContain("METHOD:PUBLISH");
    expect(ics).not.toContain("ORGANIZER");
    expect(ics).not.toContain("ATTENDEE");
    expect(calls[0].body.attachments[0].content_type).toContain("method=PUBLISH");
  });

  it("goes to the host alone, from noreply, with the List-Id the host filters on", async () => {
    await hostCopy(env, booking, "confirmed");
    const { body } = calls[0];
    expect(body.to).toEqual(["coffee@aadhar.sh"]);
    expect(body.cc).toBeUndefined();
    expect(body.from).toContain("noreply@aadhar.sh");
    expect(body.headers["List-Id"]).toContain("coffee.aadhar.sh");
  });

  // A shared UID would let the host's calendar treat this and the invitation
  // they are cc'd on as one object. Distinct, and still deterministic, so a
  // re-send after /location updates the entry rather than adding a second.
  it("uses a UID distinct from the guest invitation's, and a stable one", async () => {
    await hostCopy(env, booking, "confirmed");
    expect(icsOf()).toContain("UID:abc123def456-host@cal.aadhar.sh");
    calls.length = 0;
    await guestMail(env, booking, "confirmed");
    expect(icsOf()).toContain("UID:abc123def456@cal.aadhar.sh");
  });

  // EVENT_TITLE names the host, which is the wrong name once the entry is on
  // the host's own calendar.
  it("titles the entry with the guest and carries their address in DESCRIPTION", async () => {
    await hostCopy(env, booking, "confirmed");
    const ics = icsOf();
    expect(ics).toContain("SUMMARY:coffee with Jordan Lee");
    expect(ics).toContain("Jordan Lee <jordan@example.com>");
    expect(ics).not.toContain("SUMMARY:coffee with aadharsh");
  });

  it("says updated on a re-send, and keeps the same UID", async () => {
    await hostCopy(env, { ...booking, location: "Devoción", sequence: 1 }, "updated");
    const { body } = calls[0];
    expect(body.subject).toContain("updated");
    const ics = icsOf();
    expect(ics).toContain("UID:abc123def456-host@cal.aadhar.sh");
    expect(ics).toContain("SEQUENCE:1");
    expect(ics).toContain("Devoción");
  });

  it("carries the signed host links, and drops them once cancelled", async () => {
    const links = { location: "https://x/loc", reschedule: "https://x/move", cancel: "https://x/off" };
    await hostCopy(env, booking, "confirmed", links);
    expect(calls[0].body.html).toContain("https://x/move");
    expect(calls[0].body.html).toContain("https://x/off");
    // Stated on the mail because it is the one thing the attached event cannot
    // do: editing that entry moves the host's calendar and tells nobody.
    expect(calls[0].body.html).toContain("does not");
    calls.length = 0;
    await hostCopy(env, booking, "cancelled", links);
    expect(calls[0].body.html).not.toContain("https://x/move");
  });

  it("escapes an attacker-controlled name and topic into the host's inbox", async () => {
    await hostCopy(env, { ...booking, name: "<script>x</script>", topic: "a & b < c" }, "confirmed");
    const { body } = calls[0];
    expect(body.html).not.toContain("<script>x</script>");
    expect(body.html).toContain("&lt;script&gt;");
    expect(body.html).toContain("a &amp; b &lt; c");
  });
});

describe("guestMail confirmed → .ics attachment", () => {
  it("attaches a valid REQUEST VCALENDAR/VEVENT", async () => {
    await guestMail(env, booking, "confirmed");
    const att = calls[0].body.attachments;
    expect(att).toHaveLength(1);
    expect(att[0].filename).toBe("coffee.ics");
    expect(att[0].content_type).toContain("text/calendar");

    const ics = b64ToUtf8(att[0].content);
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("METHOD:REQUEST");
    expect(ics).toContain("UID:abc123def456@cal.aadhar.sh");
    expect(ics).toContain("DTSTART:20260514T190000Z");
    expect(ics).toContain("DTEND:20260514T193000Z");
    expect(ics).toContain("SUMMARY:coffee with aadharsh");
    expect(ics).toContain("ORGANIZER;CN=aadharsh:mailto:coffee@aadhar.sh");
    expect(ics).toContain("ATTENDEE;CN=Jordan Lee;RSVP=TRUE:mailto:jordan@example.com");
    // The guest copy carries one attendee, and the only other address on it is
    // the public booking address on ORGANIZER.
    expect(ics.match(/^ATTENDEE/gm)).toHaveLength(1);
    expect(ics).toContain("METHOD:REQUEST");
    expect(ics).toContain("\r\n"); // CRLF line endings
    expect(ics.trim().endsWith("END:VCALENDAR")).toBe(true);
  });

  it("survives an emoji / non-Latin booking (the btoa→UTF-8 fix) and round-trips", async () => {
    const uni = { ...booking, name: "José Núñez", topic: "grab coffee ☕ and talk café plans" };
    await expect(guestMail(env, uni, "confirmed")).resolves.toBeDefined();
    const ics = b64ToUtf8(calls[0].body.attachments[0].content);
    expect(ics).toContain("café");
    expect(ics).toContain("☕");
    expect(ics).toContain("ATTENDEE;CN=José Núñez");
  });

  it("escapes ICS specials and emits single (not double) newline escapes in DESCRIPTION", async () => {
    await guestMail(env, { ...booking, topic: "x, y; z" }, "confirmed");
    const ics = b64ToUtf8(calls[0].body.attachments[0].content);
    // comma + semicolon escaped inside the value …
    expect(ics).toContain("requested: x\\, y\\; z");
    // … and the structural blank line is a single \n escape, not a literal \\n
    expect(ics).toContain("z\\n\\nbooked via cal.aadhar.sh");
    expect(ics).not.toContain("\\\\n\\\\nbooked");
  });
});

describe("sendDecline + error handling", () => {
  it("sends a decline note to the requester only (no .ics)", async () => {
    await sendDecline(env, booking);
    const { body } = calls[0];
    expect(body.to).toEqual(["jordan@example.com"]);
    expect(body.attachments).toBeUndefined();
    expect(body.subject).toContain("coffee with aadharsh");
  });

  // Guest-facing mail is header-clean ON PURPOSE: a List-Id would give Gmail a
  // reason to read a 1:1 calendar invite as bulk, and the invite is the one
  // message here that has to reach an inbox. The host finds these by sender.
  it("keeps List-Id off the guest's copies", async () => {
    await sendDecline(env, booking);
    await guestMail(env, booking, "confirmed");
    expect(calls.map(({ body }) => body.to)).toEqual([["jordan@example.com"], ["jordan@example.com"]]);
    for (const { body } of calls) {
      expect(body.headers["List-Id"]).toBeUndefined();
      expect(body.headers["X-Coffee-Booking"]).toBe("abc123def456");
    }
    // The host's copy of the same booking is the one that carries it.
    await hostCopy(env, booking, "confirmed");
    expect(calls[2].body.headers["List-Id"]).toBe("coffee bookings <coffee.aadhar.sh>");
  });

  it("throws when Resend returns a non-2xx (so callers/log see the failure)", async () => {
    fetchRoutes[Symbol.dispose]();
    fetchRoutes = routeFetch({ "https://api.resend.com/emails": () => new Response("rate limited", { status: 429 }) });
    await expect(sendDecline(env, booking)).rejects.toThrow(/resend 429/);
  });
});
