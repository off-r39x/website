import { AsyncLocalStorage } from "node:async_hooks";

/**
 * SPEC-160 §8, §9, §15 (OBS-GEN-002): the correlation IDs a log event takes from the processing it belongs to.
 * `operation_id` and `operation_execution_id` come together or not at all (the logger refuses an operation without its
 * execution).
 */
export type LogCorrelation = {
  readonly request_id?: string;
  readonly operation_id?: string;
  readonly operation_execution_id?: string;
};

/**
 * Read when an event is logged, not when the context starts: an HTTP request's Operation (and its execution) can be
 * decided by a later middleware than the one that opens the context.
 */
export type LogCorrelationProvider = () => {
  readonly request_id?: string | undefined;
  readonly operation_id?: string | undefined;
  readonly operation_execution_id?: string | undefined;
};

const storage = new AsyncLocalStorage<LogCorrelationProvider>();

/**
 * Runs `fn` with `provider` as the log correlation of everything it does, across await (AsyncLocalStorage). The API
 * opens one per HTTP request (request context middleware). A worker job or item, and a reconciliation item, open one
 * at their start with their §9.1 internal key and the execution's UUIDv4 and no request_id (§8, §9.2, §22.4 item 2).
 * A nested call replaces the outer correlation inside it.
 *
 * Only inside one server operation of an HTTP request do the attempts of a REL-DB-001 automatic transaction retry
 * share the execution (§9.2, UCR-160-005). In a worker item, a reconciliation item or the initial data seed, each such
 * attempt is a new execution, so the context must give each attempt its own execution ID rather than one for the item.
 */
export function withLogCorrelation<T>(provider: LogCorrelationProvider, fn: () => T): T {
  return storage.run(provider, fn);
}

/**
 * The correlation of the current processing: only the three IDs, the operation only with its execution, and nothing
 * outside every context or when the provider throws (logging is best-effort and never changes the outcome).
 */
export function currentLogCorrelation(): LogCorrelation {
  const provider = storage.getStore();
  if (!provider) return {};
  try {
    const { request_id, operation_id, operation_execution_id } = provider();
    return {
      ...(request_id ? { request_id } : {}),
      ...(operation_id && operation_execution_id ? { operation_id, operation_execution_id } : {}),
    };
  } catch {
    return {};
  }
}
