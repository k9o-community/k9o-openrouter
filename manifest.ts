/**
 * k9o-openrouter: OpenRouter Connector (chat completions).
 *
 * Routes inference calls from extensions that declare `byo_llm_library_enabled` to OpenRouter's chat
 * completions API with the operator's own OpenRouter API key. OpenRouter forwards each request to the
 * provider that serves the chosen model. Free: the operator pays OpenRouter directly and Kilimanjaro
 * adds no markup. Available on every tier. Non-streaming only.
 *
 * Credential custody: this package holds no vendor credential, at install, at rest or at use. The key is entered once, never shown again, held by the platform's credential custody.
 * `requires` names a role and the in-boundary `bearer` shape; the platform attaches
 * `Authorization: Bearer {secret}` and binds the destination: issuer "openrouter", destination host
 * openrouter.ai (exact match).
 *
 * Category: `ai-tool` (singular). The SDK enum may not carry it yet, so `attribution` is widened locally.
 *
 * FUNCTION: one sandbox function, `bff` (src/background.ts), serves the `/infer` and `/usage` routes and
 * the one hook, `purge` (deletes the usage rows; the platform then drops the schema). No `enable` or
 * `configure` hook: operator settings are never read from the request body. NO `webhookIngress`.
 *
 * Install settings (`install_config`), admin-set and read by the function with its plugin token:
 * `default_model` (a list of at most one id: the validator refuses a string setting that can hold a vendor/model id) and `models_allowlist` (both empty until the operator sets them: until then every call
 * is refused) and three routing requests sent to OpenRouter: `deny_prompt_collection`,
 * `require_zero_retention`, `allow_provider_fallback`.
 *
 * Prompts and completions are in transit only: they are never inspected, classified, logged or stored.
 */

import type { Manifest } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

export const OPENROUTER_FUNCTION = "bff";

import { MODEL_ID_PATTERN } from "./src/model-id.ts";

export { MODEL_ID_PATTERN };

type ExternalEndpoint = {
  path: string;
  method: "GET" | "POST" | "DELETE";
  auth: "operator-jwt";
  min_role: "PROJECT_VIEWER" | "PROJECT_EDITOR" | "PROJECT_ADMIN";
  version_attribute: number;
  description: string;
};

/**
 * One `install_config[]` entry (the install-settings wire shape). Declared locally as the wire shape: the installed manifest type may not
 * carry the field yet.
 */
type InstallConfigEntry =
  | {
      readonly key: string;
      readonly label: string;
      readonly description: string;
      readonly type: "list";
      readonly default: readonly string[];
      readonly max_items: number;
      readonly item_pattern: string;
      readonly item_max_length: number;
      readonly sink: "header_value";
      readonly protected?: boolean;
    }
  | {
      readonly key: string;
      readonly label: string;
      readonly description: string;
      readonly type: "boolean";
      readonly default: boolean;
      readonly protected?: boolean;
    };

// `attribution` is widened locally: the SDK's `function_category` union does not carry `ai-tool`
// until the SDK enum carries it. Drop this widening then.
type OpenRouterConnectorManifest = Omit<Manifest, "feature_flags" | "install_config" | "attribution"> & {
  readonly install_config: readonly InstallConfigEntry[];
  readonly attribution: { readonly built_by: string; readonly function_category: "ai-tool" };
  readonly external_endpoints: readonly ExternalEndpoint[];
};

export const manifest: OpenRouterConnectorManifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "openrouter",
  name: "OpenRouter Connector",
  version: "0.1.1",

  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev",
  },

  description:
    "Route inference calls from extensions that opt into byo_llm_library_enabled to OpenRouter with your own OpenRouter API key. You name the models. Free: you pay OpenRouter directly.",

  permissions: [
    // No documents, collections, attributes or webhooks grants; a webhook subscription needs a declared verification scheme and a handler first.
    { domain: "tables", action: "schema", qualifier: "_self" },
    // Each routed request inserts one usage row (tables.insert); `purge` deletes them (tables.delete).
    { domain: "tables", action: "write", qualifier: "_self" },
    // GET /usage reads the usage rows back (tables.query), summed in the function.
    { domain: "tables", action: "read", qualifier: "_self" },
    // The one outbound call: the platform signs it with the bound `openrouter-api` credential (k9o.credentials.send).
    { domain: "egress", action: "authenticated_send", qualifier: ["openrouter-api"] },
  ],

  requires: [{ role: "openrouter-api", shape: "bearer", issuer: "openrouter", destination_hosts: ["openrouter.ai"] }],

  surfaces: {
    console: null,
    runtime_api: { spec: "./openapi.yaml", function: OPENROUTER_FUNCTION },
    background_logic: {
      functions: [
        {
          name: OPENROUTER_FUNCTION,
          runtime: "bun",
          tier: "sandbox",
          entry_point: "src/background.ts",
          description: "OpenRouter connector host: the /infer and /usage routes and the purge hook.",
        },
      ],
    },
  },

  // /infer spends the operator's own OpenRouter key (the platform attaches it), so it needs the editor role.
  // /usage only reads stored counts, and is limited to a project admin.
  external_endpoints: [
    {
      path: "/usage",
      method: "GET",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      version_attribute: 2,
      description: "Report the stored usage: request count, token totals and vendor-reported cost, in total and per model. Read-only.",
    },
    {
      path: "/infer",
      method: "POST",
      auth: "operator-jwt",
      min_role: "PROJECT_EDITOR",
      version_attribute: 2,
      description: "Route one inference call to OpenRouter chat completions with the operator's own key.",
    },
  ],

  hooks: {
    purge: { url: "POST /hooks/purge" },
  },

  schema: {
    tables: ["openrouter_connector_usage"],
    migrations: "./migrations/",
  },

  // The usage table holds the model id, the token counts, the vendor-reported cost and the time of each routed request. No prompt or completion text, no user, no address.
  personal_data: [{ table: "openrouter_connector_usage", no_personal_data: true }],

  // Settings are set by a project admin in the install settings and read by the function with its plugin token. A request body never
  // supplies one. The allowlist and the default model start empty, so a fresh install routes nothing until an admin names both.
  install_config: [
    {
      key: "models_allowlist",
      label: "Allowed models",
      description:
        "The model ids this install may route to, one per entry, in OpenRouter's vendor/model form (lowercase letters, digits, dots, underscores, colons and hyphens, up to 128 characters). A request for any other model is refused. OpenRouter's own automatic model routers are never allowed. While the list is empty, every call is refused.",
      type: "list",
      default: [],
      max_items: 100,
      item_pattern: MODEL_ID_PATTERN,
      item_max_length: 128,
      sink: "header_value",
      protected: true,
    },
    {
      key: "default_model",
      label: "Default model",
      description:
        "The one model used when a request names none (leave it empty to require every request to name a model). It must also be in the allowed models. A request that needs the default while it is empty is refused.",
      type: "list",
      default: [],
      max_items: 1,
      item_pattern: MODEL_ID_PATTERN,
      item_max_length: 128,
      sink: "header_value",
      protected: true,
    },
    {
      key: "deny_prompt_collection",
      label: "Ask for providers that do not collect prompts",
      description:
        "When on, each request asks OpenRouter to route only to providers that do not collect or train on prompts. This is an instruction sent to OpenRouter; the connector cannot verify what OpenRouter or a provider does with a prompt.",
      type: "boolean",
      default: true,
      protected: true,
    },
    {
      key: "require_zero_retention",
      label: "Ask for zero-retention providers only",
      description:
        "When on, each request asks OpenRouter to route only to zero-data-retention providers, and a call fails if none serves the model. This is an instruction sent to OpenRouter; the connector cannot verify what OpenRouter or a provider retains.",
      type: "boolean",
      default: false,
      protected: true,
    },
    {
      key: "allow_provider_fallback",
      label: "Allow another provider on failure",
      description:
        "When off, each request asks OpenRouter not to move the request to a different provider if the chosen one fails; the failure is returned. When on, OpenRouter may try other providers that serve the same model.",
      type: "boolean",
      default: false,
      protected: true,
    },
  ],

  attribution: {
    built_by: "Kilimanjaro",
    function_category: "ai-tool",
  },

  listing: {
    documentation_url: "https://github.com/k9o-community/k9o-openrouter/tree/main/docs",
    tagline: "Route extension AI calls to OpenRouter with your key.",
    description: `Lets extensions that opt into \`byo_llm_library_enabled\` send their AI calls to OpenRouter instead of the platform's models. The calls use your own OpenRouter API key. The key is entered once, never shown again, held by the platform's credential custody, and attached to each request, so the extension never sees it.

A prompt sent this way passes through OpenRouter and then through the provider that serves the model. Both process it under your OpenRouter account and their own terms. OpenRouter bills you directly, and Kilimanjaro adds no markup. The connector does not inspect, log or store prompts or answers.

You choose the allowed models and a default model; until you set them, every call is refused. Automatic model routers are never allowed. Three settings add requests to each call: ask OpenRouter to use only providers that do not collect prompts (on by default), ask for zero-retention providers only, and allow another provider if the chosen one fails (off by default). They are requests to OpenRouter, not guarantees. Each request's token count is recorded so you can see your usage.`,
    categories_secondary: ["ai-tool", "inference", "llm"],
    keywords: ["openrouter", "llm", "inference", "ai", "byo-llm", "byom"],
  },
};
