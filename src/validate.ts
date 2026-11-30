/**
 * Input validation. Model ids are checked against the operator's allowlist before anything is routed to
 * OpenRouter; message content is forwarded verbatim and never inspected beyond its shape.
 *
 * No error built here carries message content: a bad message is named by its index only.
 */

import { OPENROUTER_CONNECTOR_ERROR_CODE, OpenRouterConnectorExtensionError } from "./errors.ts";
import { MODEL_ID_PATTERN } from "./model-id.ts";

export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

/** The largest `max_tokens` a request may ask for; the docs and the OpenAPI spec name this value as the maximum. */
export const MAX_TOKENS_LIMIT = 32768;

/** `max_tokens` is optional (undefined = default); when present it must be an integer from 1 to MAX_TOKENS_LIMIT. */
export function validateMaxTokens(value: unknown, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TOKENS_LIMIT) {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.INVALID_REQUEST,
      `max_tokens must be an integer from 1 to ${MAX_TOKENS_LIMIT}.`,
      { field: "max_tokens" },
    );
  }
  return value;
}

const MODEL_ID_RE = new RegExp(MODEL_ID_PATTERN);

/** A model id is `vendor/model` in a closed grammar (at most 128 characters); it never carries a URL or host. */
export function isValidModelId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 128 && MODEL_ID_RE.test(id);
}

/**
 * True for an id that lets OpenRouter pick the model: every id in OpenRouter's own `openrouter/` namespace
 * (`openrouter/auto` and any other router), and the `:online` variant, which adds a web search step that
 * sends the prompt to a further party. The operator names a model; the connector never lets OpenRouter choose one.
 */
export function isAutoRouterModel(id: string): boolean {
  return id.startsWith("openrouter/") || id.endsWith(":online") || id.includes(":online:");
}

export function validateModelAllowlist(allowlist: unknown): string[] {
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.NOT_CONFIGURED,
      "No model is configured: set models_allowlist in the install settings.",
      { setting: "models_allowlist" },
    );
  }
  return allowlist.map((m, i) => {
    const id = typeof m === "string" ? m.trim() : "";
    if (!isValidModelId(id)) {
      throw new OpenRouterConnectorExtensionError(
        OPENROUTER_CONNECTOR_ERROR_CODE.INVALID_ALLOWLIST,
        "models_allowlist entries must be OpenRouter model ids in vendor/model form.",
        { field: "models_allowlist", index: i },
      );
    }
    return id;
  });
}

export function validateModelAgainstAllowlist(model: string, allowlist: readonly string[]): string {
  if (!isValidModelId(model) || isAutoRouterModel(model) || !allowlist.includes(model)) {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED,
      "Requested model is not allowed: it is not in the install's models_allowlist, or it is an automatic router.",
      { model: typeof model === "string" ? model.slice(0, 128) : null },
    );
  }
  return model;
}

export function validateMessages(messages: unknown): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new OpenRouterConnectorExtensionError(
      OPENROUTER_CONNECTOR_ERROR_CODE.INVALID_REQUEST,
      "messages must be a non-empty array.",
      { field: "messages" },
    );
  }
  return messages.map((msg, i) => {
    const m = (typeof msg === "object" && msg !== null ? msg : {}) as Record<string, unknown>;
    const role = m["role"];
    if (role !== "system" && role !== "user" && role !== "assistant") {
      throw new OpenRouterConnectorExtensionError(
        OPENROUTER_CONNECTOR_ERROR_CODE.INVALID_REQUEST,
        'messages[].role must be "system", "user" or "assistant".',
        { field: "messages[].role", index: i },
      );
    }
    if (typeof m["content"] !== "string") {
      throw new OpenRouterConnectorExtensionError(
        OPENROUTER_CONNECTOR_ERROR_CODE.INVALID_REQUEST,
        "messages[].content must be a string.",
        { field: "messages[].content", index: i },
      );
    }
    return { role, content: m["content"] };
  });
}
