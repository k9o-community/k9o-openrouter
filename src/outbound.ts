/**
 * k9o-openrouter: the outbound OpenRouter chat-completions call behind the credential seam.
 *
 * No code in this file reads, stores, decrypts or forwards a vendor credential. The request is
 * handed to an injected `AuthenticatedSender`, which mirrors the platform oracle verb
 * `authenticated_send(role, request)`: the extension builds the canonical request (method,
 * path-relative URL, non-secret headers, body); the platform attaches the key inside its own
 * boundary (`Authorization: Bearer {secret}`, the `bearer` shape), sends it to the destination
 * the install binds (never one the extension names; the host the manifest's `requires` declares) and returns only the
 * downstream response.
 *
 * Production wires `credentialsSender` (the platform's `k9o.credentials.send`). `refusingSender`
 * is the default where no sender is injected: it refuses with
 * OPENROUTER_CONNECTOR_CREDENTIAL_BROKER_UNAVAILABLE and does no network I/O.
 *
 * Operation: createChatCompletion (POST /api/v1/chat/completions).
 *
 * Prompts and completions are in transit only. Nothing here logs, stores or echoes a request or response body:
 * an upstream error body is read only to classify the failure and never reaches an error message or context.
 */

import { manifest } from "../manifest.ts";
import { OPENROUTER_CONNECTOR_ERROR_CODE, OpenRouterConnectorExtensionError } from "./errors.ts";

/** Credential role the install descriptor binds for OpenRouter calls (manifest `requires[].role`). */
export const OPENROUTER_CONNECTOR_ROLE = "openrouter-api";

export type SenderRequest = {
  method: string;
  /** Path-relative request target. The destination host is bound by the install. */
  url: string;
  headers?: Record<string, string>;
  body?: string;
};

export type SenderResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
};

/** Mirrors the oracle verb `authenticated_send(role, request)`. */
export interface AuthenticatedSender {
  send(role: string, request: SenderRequest): Promise<SenderResponse>;
}

/** The platform's `k9o.credentials.send`, as far as this extension needs it. */
export interface CredentialsClient {
  send(
    role: string,
    request: { method: string; url: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
}

/** The one vendor origin this connector sends to; it is the host the manifest's `requires` declares and the install binds. */
export const OPENROUTER_ORIGIN = `https://${manifest.requires![0]!.destination_hosts![0]!}`;

/** OpenRouter's chat completions path. */
export const CHAT_COMPLETIONS_PATH = "/api/v1/chat/completions";

/**
 * The production sender: `k9o.credentials.send` with the origin prefixed to the path-relative target.
 * The platform attaches the key, checks the grant and the binding, and drops a response that carries
 * the key back; refusals reach the caller as the platform's own error.
 */
export function credentialsSender(credentials: CredentialsClient): AuthenticatedSender {
  return {
    async send(role, request) {
      const res = await credentials.send(role, {
        method: request.method,
        url: `${OPENROUTER_ORIGIN}${request.url}`,
        ...(request.headers !== undefined ? { headers: request.headers } : {}),
        ...(request.body !== undefined ? { body: request.body } : {}),
      });
      return { status: res.status, headers: res.headers, body: new TextDecoder().decode(res.body) };
    },
  };
}

/** Test and fallback default (never wired in the deployed function): refuses without making a request. */
export const refusingSender: AuthenticatedSender = {
  async send(): Promise<SenderResponse> {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.CREDENTIAL_BROKER_UNAVAILABLE,
      "OpenRouter calls require the platform's authenticated-send verb, which this sender does not have. No request was made.",
    );
  },
};

/** The text OpenRouter gives for a failure, read only to classify it. Never copied into an error. */
function upstreamMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } } | null;
    const m = parsed?.error?.message;
    return typeof m === "string" ? m : "";
  } catch {
    return "";
  }
}

/** OpenRouter's wording when no endpoint satisfies the routing preferences (503, or 404 when a data policy rules every endpoint out). */
const NO_PROVIDER_RE = /routing requirements|data policy|no (allowed|available) (model )?providers?|no endpoints? found/i;

/**
 * POST /api/v1/chat/completions. `payload` is the already-validated request body (model, messages,
 * max_tokens, provider). Returns the parsed JSON response object.
 *
 * Vendor wire details are listed in docs/api-reference.md with the OpenRouter pages they come from.
 * A failure is classified by status, and for 404 and 503 by whether OpenRouter's message says that no provider
 * satisfied the routing preferences; the request is never retried with looser preferences.
 */
export async function createChatCompletion(
  payload: Record<string, unknown>,
  sender: AuthenticatedSender = refusingSender,
): Promise<Record<string, unknown>> {
  const res = await sender.send(OPENROUTER_CONNECTOR_ROLE, {
    method: "POST",
    url: CHAT_COMPLETIONS_PATH,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (res.status === 401) {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.API_KEY_INVALID,
      "OpenRouter rejected the bound API key.",
    );
  }
  if (res.status === 408 || res.status === 504) {
    throw new OpenRouterConnectorExtensionError(OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_TIMEOUT, "The call to OpenRouter timed out.");
  }
  if (res.status === 402 || res.status === 429) {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.QUOTA_EXCEEDED,
      "OpenRouter rate limit or credit limit reached.",
      { status: res.status },
    );
  }
  if ((res.status === 404 || res.status === 503) && NO_PROVIDER_RE.test(upstreamMessage(res.body))) {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.NO_COMPLIANT_PROVIDER,
      "OpenRouter reports no provider that satisfies the routing requests for this model. The request was not retried with looser settings.",
      { status: res.status },
    );
  }
  if (res.status < 200 || res.status >= 300) {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_ERROR,
      "OpenRouter returned an error response.",
      { status: res.status },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_ERROR,
      "OpenRouter returned a non-JSON response.",
      { status: res.status },
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_ERROR,
      "OpenRouter returned no completion object.",
      { status: res.status },
    );
  }
  return parsed as Record<string, unknown>;
}
