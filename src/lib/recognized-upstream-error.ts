/** A declared client refusal: retrying the identical request cannot change the verdict. */
const CLIENT_ERROR_STATUS: Record<string, 400 | 401 | 403 | 404> = {
  invalid_request_error: 400,
  authentication_error: 401,
  permission_error: 403,
  not_found_error: 404,
};

/**
 * A provider's own report that the ACCOUNT is suspended (Fireworks, 2026-09-24: HTTP 412 with a
 * null code and "Account <id> is suspended, possibly due to reaching the monthly spending limit
 * or failure to pay past invoices."). This is account state, so another combo target can serve
 * the request.
 *
 * Both halves are required. A bare 412 is an ordinary precondition failure and keeps its generic
 * handling, and the wording alone proves nothing on any other status: a 400/422 body can echo
 * prompt text back (#7625).
 */
const ACCOUNT_SUSPENDED_PATTERN = /\baccount\s+\S{1,128}\s+is suspended\b/i;

export function isProviderAccountSuspension(status: number | undefined, message: string): boolean {
  return status === 412 && message.length <= 16_384 && ACCOUNT_SUSPENDED_PATTERN.test(message);
}

/** Narrow structured classes carried through a synthesized bare-error terminal. */
export function recognizedUpstreamError(error: { type?: unknown; code?: unknown }):
  { type: string; code: string; httpStatus: 400 | 401 | 403 | 404 | 429 | 503 } | undefined {
  const code = typeof error.code === "string" ? error.code : undefined;
  const clientClass = code ?? (typeof error.type === "string" ? error.type : undefined);
  if (clientClass !== undefined && Object.hasOwn(CLIENT_ERROR_STATUS, clientClass)) {
    return { type: clientClass, code: clientClass, httpStatus: CLIENT_ERROR_STATUS[clientClass] };
  }
  // An explicit unknown code must not gain a recognized class from its type or copy.
  if (code !== undefined && ![
    "rate_limit_exceeded", "rate_limit_error",
    "usage_limit_reached", "usage_limit_exceeded",
    "server_is_overloaded", "overloaded_error",
  ].includes(code)) return undefined;
  if (code === "usage_limit_reached" || code === "usage_limit_exceeded"
    || (code === undefined && (error.type === "usage_limit_reached" || error.type === "usage_limit_exceeded"))) {
    return { type: "rate_limit_error", code: code ?? (error.type as string), httpStatus: 429 };
  }
  if (code === "rate_limit_exceeded" || code === "rate_limit_error"
    || (code === undefined && error.type === "rate_limit_error")) {
    return { type: "rate_limit_error", code: code ?? "rate_limit_exceeded", httpStatus: 429 };
  }
  if (code === "server_is_overloaded" || code === "overloaded_error"
    || (code === undefined && error.type === "overloaded_error")) {
    return { type: error.type === "overloaded_error" ? "overloaded_error" : "server_error",
      code: code ?? "server_is_overloaded", httpStatus: 503 };
  }
  return undefined;
}
