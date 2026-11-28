import type { MiddlewareHandler } from "hono";
import type { ApiEnvironment } from "../failure.ts";

/**
 * The fixed replacement for a thrown non-Error value. It carries no cause and none of the original
 * value: the value is never shown to the client or the log, and its fields (a `code`, for example)
 * must not steer the classification in errorFromException, so it always maps to INTERNAL_ERROR.
 */
class NonErrorThrownError extends Error {
  constructor() {
    super("Non-Error value thrown");
    this.name = "NonErrorThrownError";
  }
}

/**
 * Issue #63 (SPEC-140 SEC-ERR-003, SPEC-190 DEV-TS-013, SPEC-110 sections 17 / 20 / 21): Hono 4
 * calls app.onError only for an `instanceof Error` value and rethrows anything else past every
 * middleware, so the envelope, the secure headers set after `next()` and the completion log would
 * all be lost. Mounted right after secureHeaders, this replaces such a value with a fixed Error, so
 * compose hands it to onError at this layer and the outer middleware finish as for any Error. An
 * Error is normally handled at the layer that threw it; one that still reaches here (thrown by
 * onError itself) is rethrown as is, as before this middleware existed.
 */
export function nonErrorThrowMiddleware(): MiddlewareHandler<ApiEnvironment> {
  return async (_c, next) => {
    try {
      await next();
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new NonErrorThrownError();
    }
  };
}
