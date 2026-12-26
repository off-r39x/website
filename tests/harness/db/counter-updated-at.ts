import type { Client } from "pg";

/**
 * DB-TIM-004 (SPEC-100, UCR-100-007): every UPDATE of an Entry Ticket Offering or a Goods Inventory row writes
 * `updated_at = greatest(transaction_timestamp(), trunc_ms(old) + 1 ms)`. The expected value is computed by PostgreSQL from the
 * old value (as `::text`) and the transaction time the same transaction wrote elsewhere (an Order's `created_at` / `terminal_at`),
 * so a test never assumes that the previous write happened in an earlier millisecond than the transaction under test.
 */
export async function expectedCounterUpdatedAt(
  admin: Client,
  transactionTime: string,
  oldUpdatedAt: string,
): Promise<string> {
  const result = await admin.query(
    `SELECT greatest($1::timestamptz, date_trunc('milliseconds', $2::timestamptz) + interval '1 millisecond')::text AS expected`,
    [transactionTime, oldUpdatedAt],
  );
  return result.rows[0].expected as string;
}
