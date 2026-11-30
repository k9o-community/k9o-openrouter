/**
 * OPENROUTER_CONNECTOR_* extension-typed-binding error codes.
 * Extension-emitted errors live in the extension namespace; K9O_* codes are gateway-emitted.
 *
 * Prompts and completions never appear in an error: not in the message, not in the context. Untrusted
 * values (a caller-supplied model id, an upstream status) travel in `context`, never in the message.
 * Messages are constants.
 */

export const OPENROUTER_CONNECTOR_ERROR_CODE = {
  /** `models_allowlist` is empty, or `default_model` is unset when the call needs it. No model is configured; nothing is sent. */
  NOT_CONFIGURED: "OPENROUTER_CONNECTOR_NOT_CONFIGURED",

  /** Requested model not in the operator's models_allowlist, or an automatic router id. */
  MODEL_NOT_ALLOWED: "OPENROUTER_CONNECTOR_MODEL_NOT_ALLOWED",

  /** OpenRouter reports no provider that satisfies the routing requests; the call is not retried with looser settings. */
  NO_COMPLIANT_PROVIDER: "OPENROUTER_CONNECTOR_NO_COMPLIANT_PROVIDER",

  /** OpenRouter rate-limit, or credit exhausted (402 or 429 upstream). */
  QUOTA_EXCEEDED: "OPENROUTER_CONNECTOR_QUOTA_EXCEEDED",

  /** OpenRouter rejected the bound key (401 upstream). Surfaced as an upstream-auth failure. */
  API_KEY_INVALID: "OPENROUTER_CONNECTOR_API_KEY_INVALID",

  /** models_allowlist contains an invalid entry. */
  INVALID_ALLOWLIST: "OPENROUTER_CONNECTOR_INVALID_ALLOWLIST",

  /** The install settings could not be read; nothing is routed on a guess. */
  SETTINGS_UNAVAILABLE: "OPENROUTER_CONNECTOR_SETTINGS_UNAVAILABLE",

  /** The call to OpenRouter timed out (an upstream 408 or 504, or a platform timeout). No upstream text is echoed. */
  UPSTREAM_TIMEOUT: "OPENROUTER_CONNECTOR_UPSTREAM_TIMEOUT",

  /** Request payload invalid (missing messages, bad role, ...). */
  INVALID_REQUEST: "OPENROUTER_CONNECTOR_INVALID_REQUEST",

  /** Any other non-2xx status, or a non-JSON body. */
  UPSTREAM_ERROR: "OPENROUTER_CONNECTOR_UPSTREAM_ERROR",

  /**
   * No authenticated sender was injected (`refusingSender`), so the call refuses and no request is made.
   * The deployed function always injects `credentialsSender`.
   */
  CREDENTIAL_BROKER_UNAVAILABLE: "OPENROUTER_CONNECTOR_CREDENTIAL_BROKER_UNAVAILABLE",
} as const;

export type OpenRouterConnectorErrorCode = (typeof OPENROUTER_CONNECTOR_ERROR_CODE)[keyof typeof OPENROUTER_CONNECTOR_ERROR_CODE];

export const OPENROUTER_CONNECTOR_ERROR_HTTP_STATUS: Record<OpenRouterConnectorErrorCode, number> = {
  OPENROUTER_CONNECTOR_NOT_CONFIGURED: 409,
  OPENROUTER_CONNECTOR_MODEL_NOT_ALLOWED: 403,
  OPENROUTER_CONNECTOR_NO_COMPLIANT_PROVIDER: 422,
  OPENROUTER_CONNECTOR_QUOTA_EXCEEDED: 429,
  OPENROUTER_CONNECTOR_API_KEY_INVALID: 502,
  OPENROUTER_CONNECTOR_INVALID_ALLOWLIST: 400,
  OPENROUTER_CONNECTOR_SETTINGS_UNAVAILABLE: 503,
  OPENROUTER_CONNECTOR_UPSTREAM_TIMEOUT: 504,
  OPENROUTER_CONNECTOR_INVALID_REQUEST: 400,
  OPENROUTER_CONNECTOR_UPSTREAM_ERROR: 502,
  OPENROUTER_CONNECTOR_CREDENTIAL_BROKER_UNAVAILABLE: 503,
};

export type ErrorContext = Readonly<Record<string, unknown>>;

export class OpenRouterConnectorExtensionError extends Error {
  readonly code: OpenRouterConnectorErrorCode;
  readonly httpStatus: number;
  readonly context?: ErrorContext | undefined;

  constructor(code: OpenRouterConnectorErrorCode, message: string, context?: ErrorContext) {
    super(message);
    this.name = "OpenRouterConnectorExtensionError";
    this.code = code;
    this.httpStatus = OPENROUTER_CONNECTOR_ERROR_HTTP_STATUS[code];
    this.context = context;
  }
}
