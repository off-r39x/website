// Review of #162, third round (TC-OBS-REC-011-008): the integration cases of the process entries (TC-OBS-REC-011-004,
// TC-OBS-REC-011-005, TC-OBS-SEC-014-002) read the child's stdout through parseJsonLines. Every stdout line of a
// process is one JSON object (SPEC-160 OBS-LOG-002, section 22.5 OBS-REC-011 4, section 22.2 OBS-SEC-014), so the
// parser must not skip a plain text line next to a valid record, and a broken line must be a failure the caller can
// return (it used to throw inside the child's close listener, outside the test). Only empty lines are ignored.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import { parseJsonLines } from "../harness/process/json-lines.ts";

const RECORD = '{"event_name":"process.startup.failed","service":"API"}';

describe("TC-OBS-REC-011-008 the entry tests' stdout parser", () => {
  it("TC-OBS-REC-011-008 returns one object per non-empty line and ignores empty lines", () => {
    expect(parseJsonLines("")).toEqual([]);
    expect(parseJsonLines(`${RECORD}\n\n${RECORD}\n`)).toEqual([
      { event_name: "process.startup.failed", service: "API" },
      { event_name: "process.startup.failed", service: "API" },
    ]);
  });

  it.each([
    ["a plain text line next to a valid record", `${RECORD}\nError: listen EADDRINUSE\n`],
    ["a line that starts with { but is broken JSON", `${RECORD}\n{"event_name":\n`],
    ["a JSON value that is not an object", `${RECORD}\n[1]\n`],
    ["JSON null", "null\n"],
  ])("TC-OBS-REC-011-008 throws on %s", (_name, stdout) => {
    expect(() => parseJsonLines(stdout)).toThrow(/stdout line \d+/);
  });
});
