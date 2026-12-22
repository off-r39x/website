import { orderStatusResponseSchema, receiptUrlHost } from "@off-r39x/api-contract";
import { describe, expect, it } from "vitest";

// PR-L1-2e-1a C-1a-R (TC-SEC-PAY-017-001, G1): steps 1-5 of the SEC-PAY-017 receipt URL check (SPEC-140 v2.7.0 §52,
// UCR-180-008) and the response schema's use of them. Step 6 (the exact host allowlist) needs the configured set and is
// covered by TC-SEC-PAY-017-002 on the route. Written before receiptUrlHost exists, so the file fails with a missing
// export. Synthetic values only (reserved .test / .example names); no clock, network or database.

const HOST = "receipt.example.test";
const PATH = "/r/synthetic-order-501";
const BACKSLASH = String.fromCodePoint(0x5c);

describe("TC-SEC-PAY-017-001 receiptUrlHost: SEC-PAY-017 steps 1-5", () => {
  it("TC-SEC-PAY-017-001 an absolute https URL with no userinfo and no port gives its parsed host; a query or fragment does not matter", () => {
    expect(receiptUrlHost(`https://${HOST}${PATH}`)).toBe(HOST);
    expect(receiptUrlHost(`https://${HOST}${PATH}?s=ap&t=1`)).toBe(HOST);
    expect(receiptUrlHost(`https://${HOST}${PATH}#top`)).toBe(HOST);
    expect(receiptUrlHost(`https://${HOST}`)).toBe(HOST);
  });

  it("TC-SEC-PAY-017-001 the host is the parser's normalised one (step 6 compares it): upper case becomes lower case", () => {
    expect(receiptUrlHost(`https://RECEIPT.Example.TEST${PATH}`)).toBe(HOST);
  });

  it("TC-SEC-PAY-017-001 step 5: an explicit :443 is the scheme default the parser empties, so it is accepted; any other port is refused", () => {
    expect(receiptUrlHost(`https://${HOST}:443${PATH}`)).toBe(HOST);
    for (const port of ["444", "8443", "80", "1"])
      expect(receiptUrlHost(`https://${HOST}:${port}${PATH}`), port).toBeUndefined();
  });

  it("TC-SEC-PAY-017-001 step 1: a control character (Cc), a white space or a backslash anywhere in the stored string is refused before parsing, also where the parser would strip or repair it", () => {
    const bad = [
      `https://${HOST}${PATH}\n`,
      `\thttps://${HOST}${PATH}`,
      `https://${HOST}/r/synthetic\u0000order`,
      `https://${HOST}/r/synthetic\u007forder`,
      `https://${HOST}/r/synthetic\u0085order`,
      `https://rec\neipt.example.test${PATH}`,
      ` https://${HOST}${PATH}`,
      `https://${HOST}${PATH} `,
      `https://${HOST}/r/synthetic order`,
      `https://${HOST}/r/synthetic${String.fromCodePoint(0xa0)}order`,
      `https://${HOST}/r/synthetic${String.fromCodePoint(0x3000)}order`,
      `https://${HOST}/r/synthetic${String.fromCodePoint(0xfeff)}order`,
      `https://${HOST}${BACKSLASH}r${BACKSLASH}synthetic`,
      `https:${BACKSLASH}${BACKSLASH}${HOST}${PATH}`,
    ];
    for (const value of bad) expect(receiptUrlHost(value), JSON.stringify(value)).toBeUndefined();
  });

  it("TC-SEC-PAY-017-001 step 2: a relative or unparsable string is refused (no base URL)", () => {
    for (const value of [
      PATH,
      `${HOST}${PATH}`,
      `//${HOST}${PATH}`,
      "",
      "https://",
      "https://:443",
    ])
      expect(receiptUrlHost(value), JSON.stringify(value)).toBeUndefined();
  });

  it("TC-SEC-PAY-017-001 step 3: a scheme other than https: is refused", () => {
    for (const value of [
      `http://${HOST}${PATH}`,
      `HTTP://${HOST}${PATH}`,
      `ftp://${HOST}${PATH}`,
      "javascript:void(0)",
      `data:text/html,<a href="https://${HOST}">x</a>`,
      `wss://${HOST}${PATH}`,
    ])
      expect(receiptUrlHost(value), value).toBeUndefined();
  });

  it("TC-SEC-PAY-017-001 step 4: a URL whose parsed username or password is not empty is refused", () => {
    for (const value of [
      `https://user@${HOST}${PATH}`,
      `https://user:secret@${HOST}${PATH}`,
      `https://:secret@${HOST}${PATH}`,
      `https://${HOST}@evil.example.test${PATH}`,
    ])
      expect(receiptUrlHost(value), value).toBeUndefined();
  });

  it("TC-SEC-PAY-017-001 step 4 reads the parsed values (plan R-4): an empty userinfo marker leaves both empty, and the host is still checked by step 6", () => {
    expect(receiptUrlHost(`https://@${HOST}${PATH}`)).toBe(HOST);
    expect(receiptUrlHost(`https://:@${HOST}${PATH}`)).toBe(HOST);
  });
});

describe("TC-SEC-PAY-017-001 the API-ORD-003 response schema applies steps 1-5 to receipt.url", () => {
  const ref = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  const money = (amount: string) => ({ amount, currency: "JPY" });
  const confirmed = (url: string) => ({
    order_ref: ref(0x501),
    purpose: "ENTRY_TICKET_PURCHASE",
    state: "CONFIRMED",
    outcome: "CONFIRMED",
    created_at: "2026-12-01T01:02:03.456Z",
    total: money("3000"),
    items: [
      {
        line_no: 1,
        kind: "ENTRY",
        target_ref: ref(0x511),
        name: "synthetic-entry-ticket",
        quantity: 1,
        unit_price: money("3000"),
        subtotal: money("3000"),
        slot: null,
      },
    ],
    notification_summary: { status: "NONE" },
    receipt: { url },
    entitlements: { entry_ticket_refs: [ref(0x521)], reservation_ref: null, goods_item_refs: [] },
  });
  const parses = (value: unknown) => orderStatusResponseSchema.safeParse(value).success;

  it("TC-SEC-PAY-017-001 accepts the URLs that pass steps 1-5, an explicit :443 included", () => {
    for (const url of [`https://${HOST}${PATH}`, `https://${HOST}:443${PATH}?s=ap`])
      expect(parses(confirmed(url)), url).toBe(true);
  });

  it("TC-SEC-PAY-017-001 refuses a receipt.url that fails any of steps 1-5", () => {
    for (const url of [
      `https://user@${HOST}${PATH}`,
      `https://${HOST}:8443${PATH}`,
      `https://${HOST}${PATH}\n`,
      `https://${HOST}/r/a b`,
      `https://${HOST}\\r`,
      `http://${HOST}${PATH}`,
      PATH,
    ])
      expect(parses(confirmed(url)), JSON.stringify(url)).toBe(false);
  });
});
