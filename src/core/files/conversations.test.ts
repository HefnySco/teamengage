import { describe, expect, it } from "vitest";
import {
  conversationTitle,
  looksLikeEml,
  mailParticipants,
  mailTranscript,
  mboxThreads,
  parseAddressList,
  parseEml,
  splitMbox,
  threadSubject,
  unfoldHeaders,
} from "./conversations";

describe("unfoldHeaders", () => {
  it("folds continuation lines into the previous header", () => {
    const h = unfoldHeaders("From: Sara <sara@x.io>\nTo: A <a@x>,\n\tB <b@x>\n\nbody");
    expect(h.get("from")?.[0]).toBe("Sara <sara@x.io>");
    expect(h.get("to")?.[0]).toBe("A <a@x>, B <b@x>");
  });
});

describe("parseAddressList", () => {
  it("splits on commas outside quotes and parses names", () => {
    const a = parseAddressList('"Haddad, Sara" <sara@x.io>, Omar <omar@y.io>, cc@z.io');
    expect(a).toEqual([
      { name: "Haddad, Sara", address: "sara@x.io" },
      { name: "Omar", address: "omar@y.io" },
      { name: "", address: "cc@z.io" },
    ]);
  });
  it("decodes RFC-2047 display names", () => {
    const a = parseAddressList("=?utf-8?B?2LPYp9ix2KE=?= <arab@x.io>");
    expect(a[0].address).toBe("arab@x.io");
    expect(a[0].name).not.toContain("=?");
  });
});

describe("parseEml", () => {
  it("parses headers and a plain body", () => {
    const m = parseEml(
      [
        "From: Sara Haddad <sara@x.io>",
        "To: Me <me@y.io>",
        "Cc: Omar <omar@x.io>",
        "Subject: Re: roadmap sync",
        "Date: Fri, 04 Dec 2026 10:00:00 +0200",
        "Message-ID: <m1@x.io>",
        "In-Reply-To: <m0@x.io>",
        "",
        "Can you send the deck?",
        "",
        "-- Sara",
      ].join("\n"),
    );
    expect(m.from).toEqual({ name: "Sara Haddad", address: "sara@x.io" });
    expect(m.to[0].address).toBe("me@y.io");
    expect(m.cc[0].address).toBe("omar@x.io");
    expect(m.subject).toBe("Re: roadmap sync");
    expect(m.message_id).toBe("m1@x.io");
    expect(m.refs).toEqual(["m0@x.io"]);
    expect(m.body).toBe("Can you send the deck?\n\n-- Sara");
  });

  it("decodes quoted-printable bodies", () => {
    const m = parseEml(
      "Content-Type: text/plain; charset=utf-8\nContent-Transfer-Encoding: quoted-printable\n\nhello=20world=21",
    );
    expect(m.body).toBe("hello world!");
  });

  it("decodes base64 bodies", () => {
    const m = parseEml(
      `Content-Type: text/plain\nContent-Transfer-Encoding: base64\n\n${Buffer.from("meet at nine").toString("base64")}`,
    );
    expect(m.body).toBe("meet at nine");
  });

  it("picks text/plain out of a multipart/alternative message", () => {
    const m = parseEml(
      [
        'Content-Type: multipart/alternative; boundary="XYZ"',
        "",
        "--XYZ",
        "Content-Type: text/plain",
        "",
        "the plain words",
        "--XYZ",
        "Content-Type: text/html",
        "",
        "<p>the html words</p>",
        "--XYZ--",
        "",
      ].join("\n"),
    );
    expect(m.body).toBe("the plain words");
  });
});

describe("looksLikeEml", () => {
  it("accepts a header block", () => {
    expect(looksLikeEml("From: a@x\nTo: b@y\n\nhi")).toBe(true);
  });
  it("rejects a chat transcript", () => {
    expect(looksLikeEml("Sara: good morning\nOmar: hi")).toBe(false);
  });
});

describe("mbox", () => {
  const eml = (id: string, subject: string, refs = "", from = "Sara <sara@x.io>") =>
    [
      `From sara@x.io  Fri Dec 04 10:00:00 2026`,
      `From: ${from}`,
      "To: Me <me@y.io>",
      `Subject: ${subject}`,
      `Date: Fri, 04 Dec 2026 10:00:0${id.slice(-1)} +0200`,
      `Message-ID: <${id}>`,
      refs ? `References: ${refs}` : undefined,
      "",
      `body of ${id}`,
      "",
    ]
      .filter((l): l is string => l !== undefined)
      .join("\n");

  it("splits on From lines", () => {
    const text = `${eml("m1", "one")}\n${eml("m2", "two")}`;
    expect(splitMbox(text)).toHaveLength(2);
  });

  it("groups replies with their parent into one thread", () => {
    const text = [
      eml("m1", "budget question"),
      eml("m2", "Re: budget question", "<m1>"),
      eml("m3", "unrelated mail"),
      eml("m4", "Re: budget question", "<m2>"),
      eml("m5", "lunch?"),
    ].join("\n");
    const threads = mboxThreads(text);
    expect(threads).toHaveLength(3);
    const sizes = threads.map((t) => t.length).sort();
    expect(sizes).toEqual([1, 1, 3]);
  });

  it("joins threads by subject when ids are missing", () => {
    const text = [eml("m1", "standup notes"), eml("m2", "Re: standup notes")].join("\n");
    expect(mboxThreads(text)).toHaveLength(1);
  });

  it("produces ## human turns for the transcript", () => {
    const threads = mboxThreads(`${eml("m1", "hi")}\n${eml("m2", "Re: hi", "<m1>", "Me <me@y.io>")}`);
    const t = mailTranscript(threads[0]);
    expect(t.split("## human —").length - 1).toBe(2);
    expect(t).toContain("Sara <sara@x.io>");
    expect(t).toContain("Me <me@y.io>");
  });
});

describe("misc", () => {
  it("threadSubject strips prefixes and tags", () => {
    expect(threadSubject("[de] Re: Re: Fwd: the real topic")).toBe("the real topic");
  });
  it("mailParticipants dedupes across From/To/Cc", () => {
    const m = parseEml(
      "From: Sara <sara@x.io>\nTo: Sara <sara@x.io>, Omar <omar@x.io>\nCc: omar@x.io\n\nx",
    );
    expect(mailParticipants(m)).toHaveLength(2);
  });
  it("conversationTitle prefers the subject and trims", () => {
    const t = mboxThreads("From s@x  Fri Dec 04 10:00:00 2026\nFrom: a@x\nSubject: weekly sync\n\nbody")[0];
    expect(conversationTitle(t, "fallback")).toBe("weekly sync");
  });
});
