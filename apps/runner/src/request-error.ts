import type { ErrorCode } from "@yourterms/protocol";

/** A request that fails with one of the protocol's error codes. */
export class RequestError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** What a thrown value says: an error's message, or anything else as a string. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
