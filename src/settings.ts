/**
 * The install's own settings, read with this dispatch's plugin token.
 *
 * `GET /@<project>/extensions/<slug>/config` is the call behind the platform's `extensions.readConfig`:
 * it answers the effective value of every setting the installed manifest declares (`install_config`),
 * the declared default where an admin set nothing. The base URL, project and token all come from the
 * dispatch frame, so no host is named here.
 *
 * Settings are admin-set and never come from a request body. Any failure to read them (a refusal, an
 * unreadable body, a network error) is SETTINGS_UNAVAILABLE and the route answers 503: the handler is
 * never given a guessed or default allowlist.
 *
 * There is no built-in model: `default_model` and `models_allowlist` pass through exactly as stored, and the handler
 * refuses a call that needs a value that is not set. The three routing settings fail toward the more
 * restrictive reading: a stored value of the wrong type counts as the restrictive one.
 */

import { OPENROUTER_CONNECTOR_ERROR_CODE, OpenRouterConnectorExtensionError } from "./errors.ts";

export interface OperatorSettings {
  default_model?: string;
  models_allowlist?: unknown;
  /** Ask OpenRouter to use only providers that do not collect or train on prompts. Default true. */
  deny_prompt_collection?: boolean;
  /** Ask OpenRouter to use only zero-data-retention endpoints. Default false. */
  require_zero_retention?: boolean;
  /** Let OpenRouter move a failed request to another provider. Default false. */
  allow_provider_fallback?: boolean;
}

export type SettingsSource = {
  baseUrl: string;
  projectSlug: string;
  extensionSlug: string;
  pluginToken: string;
  fetchFn?: typeof globalThis.fetch;
};

function unavailable(): OpenRouterConnectorExtensionError {
  return new OpenRouterConnectorExtensionError(
    OPENROUTER_CONNECTOR_ERROR_CODE.SETTINGS_UNAVAILABLE,
    "The install settings could not be read, so no request was routed.",
  );
}

/** A routing setting: `true`/`false` as stored; absent takes the declared default; any other type takes the restrictive reading. */
function flag(v: unknown, declaredDefault: boolean, restrictive: boolean): boolean {
  if (v === undefined) return declaredDefault;
  return typeof v === "boolean" ? v : restrictive;
}

export async function readOperatorSettings(source: SettingsSource): Promise<OperatorSettings> {
  const fetchFn = source.fetchFn ?? globalThis.fetch;
  let values: Record<string, unknown>;
  try {
    const url = `${source.baseUrl}/@${encodeURIComponent(source.projectSlug)}/extensions/${encodeURIComponent(source.extensionSlug)}/config`;
    const res = await fetchFn(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${source.pluginToken}`, Accept: "application/json" },
    });
    if (!res.ok) throw unavailable();
    const body = (await res.json()) as { data?: { values?: unknown } } | null;
    const v = body?.data?.values;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw unavailable();
    values = v as Record<string, unknown>;
  } catch (e) {
    if (e instanceof OpenRouterConnectorExtensionError) throw e;
    throw unavailable();
  }
  // `default_model` is stored as a list of at most one id; a bare string is read the same way.
  const rawDefault = values["default_model"];
  const first = Array.isArray(rawDefault) ? rawDefault[0] : rawDefault;
  return {
    ...(typeof first === "string" && first.trim().length > 0 ? { default_model: first.trim() } : {}),
    // Passed on as read: the handler validates it and treats a missing or empty list as "not configured".
    models_allowlist: values["models_allowlist"],
    deny_prompt_collection: flag(values["deny_prompt_collection"], true, true),
    require_zero_retention: flag(values["require_zero_retention"], false, true),
    allow_provider_fallback: flag(values["allow_provider_fallback"], false, false),
  };
}
