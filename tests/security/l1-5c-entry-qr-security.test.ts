import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROKEN_ROWS,
  bearer,
  createRecordingQrStore,
  expectAbsent,
  fakeTicket,
  keyringV1,
  MISSING_TICKET_REF,
  payloadFrom,
  payloadOf,
  qrPath,
  qrRig,
  refusal,
  sealedToken,
  secretsOf,
  TICKET_REF,
  type TokenRowLike,
} from "../harness/api/owner-ticket-qr.ts";
import { expectSameQr, syntheticQrKeyring } from "../harness/qr.ts";

// PR-L1-5c (TC-SEC-QR-010-001, TC-SEC-QR-009-002, TC-SEC-QR-001-002, TC-INF-SEC-001-001, G5): fail closed without a
// plaintext or other-key fallback, and no payload, token, digest, material or key in a log, an error, a response header
// or what the store is given (SEC-QR-001, SEC-QR-006, SEC-QR-009, SEC-QR-010, INF-SEC-001, REL-TQR-011, DB-TQR-002,
// SPEC-110 §33). Written before the route exists. Synthetic data only; failures never print a value.

afterEach(() => {
  vi.restoreAllMocks();
});

const rigWith = (token: TokenRowLike | null, keyring = keyringV1()) =>
  qrRig({ keyring, store: createRecordingQrStore([fakeTicket({ token })]) });

/** Everything the request leaves behind except a successful body. */
const trailOf = (r: ReturnType<typeof qrRig>, res: Response) => {
  const headers: string[] = [];
  res.headers.forEach((value, name) => {
    headers.push(`${name}: ${value}`);
  });
  return [...r.lines, ...headers, JSON.stringify(r.store.inputs)].join("\n");
};

/** Captures what is written outside the logger. */
const captureConsole = () => {
  const written: string[] = [];
  const keep = (...args: unknown[]) => {
    written.push(
      args.map((a) => (a instanceof Error ? String(a.stack) : JSON.stringify(a))).join(" "),
    );
    return true;
  };
  for (const method of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, method).mockImplementation(keep);
  vi.spyOn(process.stdout, "write").mockImplementation(keep);
  vi.spyOn(process.stderr, "write").mockImplementation(keep);
  return written;
};

describe("TC-SEC-QR-010-001 an unrestorable Token fails closed (SEC-QR-006, SEC-QR-010, REL-TQR-007, TQR-TOK-011)", () => {
  it.each(BROKEN_ROWS)(
    "TC-SEC-QR-010-001 %s: no payload of any kind, no replacement Token, on every retry",
    async (_label, _condition, breakRow) => {
      const keyring = keyringV1();
      const good = sealedToken(keyring);
      const row = breakRow(keyring, good.row);
      const r = rigWith(row, keyring);
      for (let i = 0; i < 2; i++) {
        const res = await r.qr();
        const text = await res.clone().text();
        expect(await refusal(res)).toMatchObject({ status: 409 });
        expectAbsent(text, secretsOf(keyring, good.payload, row), "the 409 body");
      }
      expect(r.store.sequence).not.toContain("provision");
      expect(r.store.issued).toEqual([]);
      expect(r.store.ticket().token).toEqual(row);
    },
  );
});

describe("TC-SEC-QR-009-002 only an allowed key version is used, and only the row's (SEC-QR-009, SEC-QR-008, REL-TQR-005)", () => {
  it("TC-SEC-QR-009-002 a row of a version that is not allowed is not opened with the current key: 503, nothing written", async () => {
    const other = sealedToken(syntheticQrKeyring({ current: 2 }));
    const r = rigWith(other.row);
    const res = await r.qr();
    const text = await res.clone().text();
    expect(await refusal(res)).toMatchObject({ status: 503, code: "TEMPORARY_UNAVAILABLE" });
    expectAbsent(
      text,
      secretsOf(syntheticQrKeyring({ current: 2 }), other.payload, other.row),
      "503",
    );
    expect(r.store.sequence).toEqual(["find", "read"]);
  });

  it("TC-SEC-QR-009-002 a row that names another allowed version than it was sealed with is not tried with the other key", async () => {
    const keyring = syntheticQrKeyring({ current: 2, allowed: [1, 2] });
    const good = sealedToken(keyring);
    const r = rigWith({ ...good.row, protectionKeyVersion: 1 }, keyring);
    expect(await refusal(await r.qr())).toMatchObject({
      status: 409,
      code: "CONSISTENCY_REVIEW_REQUIRED",
    });
    expect(r.store.cases).toMatchObject([{ condition: "AEAD_AUTHENTICATION_FAILED" }]);
  });

  it("TC-SEC-QR-009-002 an older allowed version is read and left as it is", async () => {
    const old = sealedToken(syntheticQrKeyring({ current: 1, allowed: [1, 2] }));
    const r = rigWith(old.row, syntheticQrKeyring({ current: 2, allowed: [1, 2] }));
    expectSameQr(await payloadFrom(await r.qr()), old.payload);
    expect(r.store.ticket().token?.protectionKeyVersion).toBe(1);
    expect(r.store.sequence).toEqual(["find", "read"]);
  });
});

describe("TC-SEC-QR-001-002 no payload, token, digest, material or key leaves the request (SEC-QR-001, REL-TQR-011, DB-TQR-002, SPEC-110 §33)", () => {
  it("TC-SEC-QR-001-002 the issue and a repeat: the store gets no payload or raw token, and the logs and headers hold nothing", async () => {
    const written = captureConsole();
    const r = rigWith(null);
    const first = await r.qr();
    const payload = await payloadFrom(first);
    const second = await r.qr(TICKET_REF.toUpperCase());
    expectSameQr(await payloadFrom(second), payload);
    const row = r.store.ticket().token as TokenRowLike;
    expectSameQr(payloadOf(r.keyring, row), payload);
    const secrets = secretsOf(r.keyring, payload, row);
    expectAbsent(trailOf(r, first), secrets, "first issue");
    expectAbsent(trailOf(r, second), secrets, "repeat");
    expectAbsent(written.join("\n"), secrets, "console");
    expect(r.store.issuedKeys).toEqual([
      ["lookupDigest", "protectedTokenMaterial", "protectionKeyVersion"],
    ]);
    // The only values the store got besides the row are the two Public References.
    for (const input of r.store.inputs)
      expect(Object.keys(input).sort()).toEqual(["profileRef", "ticketRef"]);
    const token = Buffer.from(payload.split(".")[2] ?? "", "base64url");
    for (const bytes of [row.lookupDigest, row.protectedTokenMaterial]) {
      expect(Buffer.from(bytes).includes(token), "raw token written").toBe(false);
      expect(Buffer.from(bytes).includes(Buffer.from("r39x1.")), "payload written").toBe(false);
    }
  });

  it("TC-SEC-QR-001-002 every refused path: body, lines, headers and the lifecycle and Case inputs hold nothing", async () => {
    const written = captureConsole();
    const keyring = keyringV1();
    const good = sealedToken(keyring);
    const scenarios: [string, TokenRowLike, (r: ReturnType<typeof qrRig>) => void, number][] = [
      ["terminal", good.row, (r) => Object.assign(r.store.ticket(), { state: "USED" }), 409],
      ["check-in", good.row, (r) => Object.assign(r.store.ticket(), { checkedIn: true }), 409],
      [
        "not the owner's",
        good.row,
        (r) => Object.assign(r.store.ticket(), { confirmed: false }),
        404,
      ],
      ["read unavailable", good.row, (r) => r.store.queue("read", { kind: "unavailable" }), 503],
      ...BROKEN_ROWS.map(
        ([label, , breakRow]) =>
          [label, breakRow(keyring, good.row), () => {}, 409] as [
            string,
            TokenRowLike,
            () => void,
            number,
          ],
      ),
      [
        "Case unknown",
        { ...good.row, lookupDigest: new Uint8Array(32).fill(1) },
        (r) => r.store.queue("openCase", { kind: "commit_unknown" }),
        503,
      ],
    ];
    for (const [label, row, arrange, status] of scenarios) {
      const r = rigWith(row, keyring);
      arrange(r);
      const res = await r.qr();
      expect(res.status, label).toBe(status);
      const secrets = [
        ...secretsOf(keyring, good.payload, good.row),
        ...secretsOf(keyring, good.payload, row),
      ];
      expectAbsent(await res.clone().text(), secrets, `${label} body`);
      expectAbsent(trailOf(r, res), secrets, `${label} trail`);
      expect(r.lines.length, label).toBeGreaterThan(0);
    }
    expectAbsent(written.join("\n"), secretsOf(keyring, good.payload, good.row), "console");
  });

  it("TC-SEC-QR-001-002 a store error whose message holds a digest is answered 500 without it", async () => {
    const written = captureConsole();
    const keyring = keyringV1();
    const good = sealedToken(keyring);
    const r = rigWith(null, keyring);
    r.store.throws(
      "provision",
      Object.assign(new Error(`duplicate ${Buffer.from(good.row.lookupDigest).toString("hex")}`), {
        code: "23505",
        detail: `Key (lookup_digest)=(${Buffer.from(good.row.lookupDigest).toString("hex")})`,
      }),
    );
    const res = await r.qr();
    const text = await res.clone().text();
    expect(await refusal(res)).toMatchObject({
      status: 500,
      code: "INTERNAL_ERROR",
      details: null,
    });
    const secrets = secretsOf(keyring, good.payload, good.row);
    expectAbsent(text, secrets, "500 body");
    expectAbsent(trailOf(r, res), secrets, "500 trail");
    expectAbsent(written.join("\n"), secrets, "console");
  });

  it("TC-SEC-QR-001-002 another Profile's request and a request with a payload in the query do not echo or log it", async () => {
    const keyring = keyringV1();
    const good = sealedToken(keyring);
    const r = rigWith(good.row, keyring);
    const missing = await r.send(qrPath(MISSING_TICKET_REF, `?qr_payload=${good.payload}`), {
      headers: bearer,
    });
    expect(missing.status).toBe(404);
    expect(r.store.sequence).toEqual(["find"]);
    expectAbsent(await missing.text(), secretsOf(keyring, good.payload, good.row), "404");
    expectAbsent(r.lines.join("\n"), secretsOf(keyring, good.payload, good.row), "404 lines");
  });
});

describe("TC-INF-SEC-001-001 QR keys come from the Secret configuration only (SEC-KEY-002, SEC-KEY-005, INF-SEC-001, SPEC-180 §26)", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "apps",
      "packages",
      "scripts",
      "tests/fixtures",
      "tests/harness",
      "docs/backend-foundation.md",
      ".env.example",
      ".github",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  )
    .split("\n")
    .filter((file) => /\.(ts|tsx|mts|cts|js|mjs|json|ya?ml|sql|md|toml|example)$/.test(file));
  const sources = files.flatMap((file) => {
    try {
      return [[file, readFileSync(`${root}/${file}`, "utf8")] as const];
    } catch {
      return [];
    }
  });

  it("TC-INF-SEC-001-001 no source, fixture or configuration file holds a key value, a keyring literal or a QR payload", () => {
    expect(sources.length).toBeGreaterThan(100);
    const patterns: [string, RegExp][] = [
      ["a key literal", /(hmacKey|aeadKey)\\?["']?\s*[:=]\s*\\?["'`][A-Za-z0-9+/]{43}=/],
      ["a QR_KEYRING value", /QR_KEYRING\s*[=:]\s*["'`]?\s*\[\s*\{\s*\\?["']version/],
      ["a QR payload", /r39x1\.(ent|krk)\.[A-Za-z0-9_-]{43}/],
    ];
    const found = sources.flatMap(([file, text]) =>
      patterns.filter(([, pattern]) => pattern.test(text)).map(([what]) => `${file}: ${what}`),
    );
    expect(found).toEqual([]);
  });

  it("TC-INF-SEC-001-001 the API reads no environment variable: the keyring arrives as a dependency", () => {
    const offenders = sources
      .filter(([file]) => file.startsWith("apps/api/src/api/"))
      .filter(([, text]) => /process\.env/.test(text))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });
});
