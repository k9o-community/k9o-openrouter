/**
 * BFF handler logic, dependency-injected so it can be exercised without the extension runtime.
 * background.ts wires the real tables client and the production sender.
 *
 * Nothing here holds a vendor credential: the OpenRouter call goes through the AuthenticatedSender
 * seam (outbound.ts).
 *
 * Configuration (`default_model`, `models_allowlist` and the three routing settings) is operator
 * configuration. It is never read from the request body: the caller must not choose the operator's
 * allowlist or loosen the routing. background.ts reads them from the install settings per dispatch
 * (src/settings.ts) and passes them as `HandlerDeps.settings`. There is no built-in model: an empty
 * `models_allowlist`, or a call that needs `default_model` while it is unset, is refused with
 * NOT_CONFIGURED before any request is made.
 *
 * Prompts and completions are in transit only. They are forwarded and returned, never inspected,
 * classified, logged, stored in the usage table or put in an error. The one log line (a failed usage
 * write) carries the model id and the error's name and code, never a body.
 *
 * Credit: a wallet with no platform inference credit never blocks this path. K9O_OUT_OF_TOKENS
 * applies to platform-served inference only; BYOM calls are billed by OpenRouter to the customer, and
 * this extension never raises that code.
 */

import { validateModelAllowlist, validateModelAgainstAllowlist, validateMessages, validateMaxTokens } from "./validate.ts";
import { createChatCompletion, refusingSender, type AuthenticatedSender } from "./outbound.ts";
import { OPENROUTER_CONNECTOR_ERROR_CODE, OpenRouterConnectorExtensionError } from "./errors.ts";
import type { OperatorSettings } from "./settings.ts";

export type { OperatorSettings };

export const USAGE_TABLE = "openrouter_connector_usage";
export const DEFAULT_MAX_TOKENS = 1024;

export type HandlerResponse = { status: number; body: unknown };

export interface HandlerDeps {
  tables: {
    insert(table: string, row: Record<string, unknown>): Promise<unknown>;
  };
  sender?: AuthenticatedSender;
  /** Operator settings from the install. Routing settings left out take their declared defaults. */
  settings?: OperatorSettings;
}

type Body = Record<string, unknown> | null | undefined;

/** The provider-preferences object OpenRouter takes on a chat completion (`provider.data_collection`, `provider.zdr`, `provider.allow_fallbacks`). */
export function providerPreferences(settings: OperatorSettings | undefined): Record<string, unknown> {
  const deny = settings?.deny_prompt_collection ?? true;
  const zdr = settings?.require_zero_retention ?? false;
  const fallback = settings?.allow_provider_fallback ?? false;
  return {
    data_collection: deny ? "deny" : "allow",
    // Sent only when asked for: `zdr: false` would not loosen anything and the field stays out of the request.
    ...(zdr ? { zdr: true } : {}),
    allow_fallbacks: fallback,
  };
}

/** Usage metering is the operator's cost visibility; a metering failure never fails inference. */
async function recordUsage(
  deps: HandlerDeps,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cost: number | null,
): Promise<void> {
  try {
    // The usage table has no unique key (one row per routed request), so this is an insert; an upsert
    // with no conflict target is refused by the SDK before any request is made.
    await deps.tables.insert(USAGE_TABLE, {
      recorded_at: new Date().toISOString(),
      model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_credits: cost,
    });
  } catch (e) {
    reportUsageFailure(model, e);
  }
}

/**
 * One structured stderr line per failed usage write (the function's captured log). Names the error's type and code;
 * never its message (which a database can fill with row values), the prompt, the completion or a row value.
 */
function reportUsageFailure(model: string, e: unknown): void {
  const err = e as { name?: unknown; code?: unknown } | null;
  console.error(
    JSON.stringify({
      level: "error",
      event: "usage_metering_failed",
      extension: "openrouter",
      table: USAGE_TABLE,
      model,
      error_name: typeof err?.name === "string" ? err.name : "Error",
      ...(typeof err?.code === "string" ? { error_code: err.code } : {}),
    }),
  );
}

function notConfigured(setting: "models_allowlist" | "default_model"): OpenRouterConnectorExtensionError {
  return new OpenRouterConnectorExtensionError(
    OPENROUTER_CONNECTOR_ERROR_CODE.NOT_CONFIGURED,
    `No model is configured: set ${setting} in the install settings.`,
    { setting },
  );
}

export async function handleInfer(body: Body, deps: HandlerDeps): Promise<HandlerResponse> {
  // Operator settings come from deps.settings (the install), never from the request body.
  const settings = deps.settings;
  const rawAllowlist = settings?.models_allowlist;
  // Fail closed: no configured allowlist means no model is allowed (never a built-in list).
  if (!Array.isArray(rawAllowlist) || rawAllowlist.length === 0) throw notConfigured("models_allowlist");

  const named = typeof body?.["model"] === "string" ? (body["model"] as string) : undefined;
  if (named === undefined && (typeof settings?.default_model !== "string" || settings.default_model === "")) {
    throw notConfigured("default_model");
  }
  const requestedModel = named ?? (settings?.default_model as string);
  const systemPrompt = typeof body?.["system"] === "string" ? body["system"] : undefined;
  const maxTokens = validateMaxTokens(body?.["max_tokens"], DEFAULT_MAX_TOKENS);

  const allowlist = validateModelAllowlist(rawAllowlist);
  const model = validateModelAgainstAllowlist(requestedModel, allowlist);
  const messages = validateMessages(body?.["messages"]);

  const payload: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    messages: systemPrompt ? [{ role: "system", content: systemPrompt }, ...messages] : messages,
    provider: providerPreferences(settings),
  };

  const responseBody = await createChatCompletion(payload, deps.sender ?? refusingSender);

  const usage = responseBody["usage"] as Record<string, unknown> | undefined;
  const inputTokens = typeof usage?.["prompt_tokens"] === "number" ? (usage["prompt_tokens"] as number) : 0;
  const outputTokens = typeof usage?.["completion_tokens"] === "number" ? (usage["completion_tokens"] as number) : 0;
  const cost = typeof usage?.["cost"] === "number" && Number.isFinite(usage["cost"]) ? (usage["cost"] as number) : null;
  const returnedModel = typeof responseBody["model"] === "string" ? responseBody["model"].slice(0, 200) : model;
  await recordUsage(deps, returnedModel, inputTokens, outputTokens, cost);

  const choices = responseBody["choices"] as Record<string, unknown>[] | undefined;
  const first = Array.isArray(choices) ? choices[0] : undefined;
  const message = first?.["message"] as Record<string, unknown> | undefined;
  const textContent = typeof message?.["content"] === "string" ? message["content"] : null;
  const servedBy = typeof responseBody["provider"] === "string" ? responseBody["provider"] : null;

  const normalised: Record<string, unknown> = {
    content: textContent,
    stop_reason: first?.["finish_reason"] ?? null,
    model_provenance: {
      model: returnedModel,
      requested_model: model,
      // OpenRouter's name for the provider that served the request, when the response gives one.
      provider: servedBy,
      via: "openrouter",
    },
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, ...(cost !== null ? { cost } : {}) },
  };

  return { status: 200, body: normalised };
}
