// Test-only: the stdout of a process entry as its JSON records (SPEC-160 OBS-LOG-002: every line is one JSON object).
// Production code does not reach this file.

/**
 * One object per non-empty line. Any other line (plain text, broken JSON, a JSON value that is not an object) throws,
 * so a caller can fail the test instead of skipping the line (review of #162, TC-OBS-REC-011-008).
 */
export function parseJsonLines(stdout: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const [index, line] of stdout.split("\n").entries()) {
    if (line === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(
        `stdout line ${index + 1} is not JSON: ${JSON.stringify(line.slice(0, 200))}`,
      );
    }
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error(
        `stdout line ${index + 1} is not a JSON object: ${JSON.stringify(line.slice(0, 200))}`,
      );
    records.push(value as Record<string, unknown>);
  }
  return records;
}
