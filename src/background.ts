/**
 * OpenRouter connector host: the sandbox-tier function `bff` the manifest names in
 * `surfaces.runtime_api.function`. The gateway forwarder dispatches an operator request to it as a
 * frame whose `context.kind` is "bff" (a lifecycle hook as "hook"); the `:8081` invoke server routes
 * it to `k9o.bff.dispatch` / `k9o.hooks.dispatch`, which run the handlers registered here.
 *
 * The plugin token is minted per dispatch and rides the frame context, so the SDK client, the
 * tables client and the credentials sender are built PER DISPATCH from `ctx.client`, never
 * once at module load. The client that owns the registries is built from an inert boot context and
 * is never used for I/O.
 *
 * No vendor key is held here. The OpenRouter call goes through `k9o.credentials.send` under the
 * `openrouter-api` role; the platform attaches the key and pins the destination.
 *
 * Routes (one per spec path; `k9o.bff.handle` is keyed by path only):
 *   POST /infer     route one inference call to OpenRouter chat completions
 *   GET  /usage     the stored usage rows, summed (project admin, read-only)
 * Hooks:
 *   purge           delete this project's usage rows (idempotent; the platform then drops the schema)
 */

import {
  createExtensionClient,
  startInvokeServer,
  type CreateExtensionClientOptions,
  type ExtensionClient,
} from "@k9o/extension-runtime";
import { handleInfer, USAGE_TABLE, type HandlerDeps, type HandlerResponse } from "./handlers.ts";
import { handleUsage, type UsageDeps } from "./usage.ts";
import { readOperatorSettings, type OperatorSettings } from "./settings.ts";
import { credentialsSender, type CredentialsClient } from "./outbound.ts";
import { OPENROUTER_CONNECTOR_ERROR_CODE, OpenRouterConnectorExtensionError } from "./errors.ts";

export const FUNCTION_NAME = "bff";
export const EXTENSION_SLUG = "openrouter";

export const PATH_INFER = "/infer" as const;
/** The routes this function serves; the manifest's `external_endpoints` and the spec list the same. */
export const PATH_USAGE = "/usage" as const;
export const ROUTES = [
  { method: "POST", path: PATH_INFER },
  { method: "GET", path: PATH_USAGE },
] as const;

type Frame = { client: Partial<NonNullable<CreateExtensionClientOptions["context"]>> };

/** The pieces of the per-dispatch client the handlers use. */
export type DispatchClient = {
  tables: HandlerDeps["tables"] &
    UsageDeps["tables"] & {
    delete(table: string, filter: { field: string; op: "gte"; value: number }[]): Promise<unknown>;
  };
  credentials: CredentialsClient;
  /** The install's own settings (allowlist and default model), read with this dispatch's plugin token. */
  readSettings(): Promise<OperatorSettings>;
};
export type ClientFactory = (ctx: Frame) => DispatchClient;

/** Per-dispatch client from THIS dispatch's frame context. `createExtensionClient` throws when the
 * token, base URL, project id or project slug is missing, which surfaces as a 500 and not a call
 * made with someone else's (or a stale) credentials. */
export const clientForDispatch: ClientFactory = (ctx) => {
  const context = { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG } as NonNullable<
    CreateExtensionClientOptions["context"]
  >;
  const client = createExtensionClient({ context });
  // The client above throws when the token, base URL or project is missing, so the four values below are present.
  return Object.assign(client as unknown as Omit<DispatchClient, "readSettings">, {
    readSettings: () =>
      readOperatorSettings({
        baseUrl: context.baseUrl as string,
        projectSlug: context.projectSlug as string,
        extensionSlug: context.extensionSlug as string,
        pluginToken: context.pluginToken as string,
      }),
  }) as DispatchClient;
};

const BOOT_CONTEXT = {
  pluginToken: "boot-registry-only",
  baseUrl: "https://boot-registry-only.invalid",
  projectId: "boot-registry-only",
  projectSlug: "boot-registry-only",
  extensionSlug: EXTENSION_SLUG,
} as const;

/** Where a platform refusal (a KError thrown by the SDK) lands when the route gives no status of its own. */
const PLATFORM_STATUS: Record<string, number> = {
  K9O_INVALID_FIELD_VALUE: 400,
  K9O_EXTENSION_PERMISSION_DENIED: 403,
  K9O_ACCESS_DENIED: 403,
  K9O_RATE_LIMITED: 429,
  K9O_UPSTREAM_UNAVAILABLE: 502,
};

function isPlatformError(e: unknown): e is Error & { code: string; context?: Record<string, unknown> } {
  return e instanceof Error && e.name === "KError" && typeof (e as { code?: unknown }).code === "string";
}

/** An abort or timeout from the network layer, or a platform refusal whose code names a timeout. */
function isTimeout(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { name, code } = e as { name?: unknown; code?: unknown };
  if (name === "TimeoutError" || name === "AbortError") return true;
  return typeof code === "string" && /TIMEOUT|TIMED_OUT/.test(code);
}

/**
 * Turn what a handler threw into the route's answer. The connector's own errors keep their status;
 * a platform refusal (grant missing, binding refused, rate limited, reflected credential dropped)
 * keeps the platform's own code, message and context. Anything else is a bug and propagates (500).
 */
export function errorResponse(e: unknown): HandlerResponse {
  if (isTimeout(e)) {
    // A timeout never echoes what the platform or the network said about it: a stable code and a constant message.
    return {
      status: 504,
      body: { code: OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_TIMEOUT, message: "The call to OpenRouter timed out." },
    };
  }
  if (e instanceof OpenRouterConnectorExtensionError) {
    return {
      status: e.httpStatus,
      body: { code: e.code, message: e.message, ...(e.context !== undefined ? { context: e.context } : {}) },
    };
  }
  if (isPlatformError(e)) {
    return {
      status: PLATFORM_STATUS[e.code] ?? 502,
      body: { code: e.code, message: e.message, ...(e.context !== undefined ? { context: e.context } : {}) },
    };
  }
  throw e;
}

async function respond(run: () => Promise<HandlerResponse>): Promise<HandlerResponse> {
  try {
    return await run();
  } catch (e) {
    return errorResponse(e);
  }
}

/** Registers the route and the hook; returns the same client so a caller can serve it. */
export function registerOpenRouterBackground(k9o: ExtensionClient, clientFor: ClientFactory = clientForDispatch): ExtensionClient {
  k9o.bff.handle(PATH_INFER, async (req, ctx) =>
    respond(async () => {
      const client = clientFor(ctx);
      const body = (req.body ?? null) as Record<string, unknown> | null;
      return handleInfer(body, {
        tables: client.tables,
        sender: credentialsSender(client.credentials),
        // Read per dispatch, never from the body. A failed read is a 503 and nothing is routed.
        settings: await client.readSettings(),
      });
    }),
  );

  k9o.bff.handle(PATH_USAGE, async (req, ctx) =>
    respond(async () => {
      const client = clientFor(ctx);
      return handleUsage(req.query ?? {}, { tables: client.tables as unknown as UsageDeps["tables"] });
    }),
  );

  // Deleting the usage rows is idempotent, so the at-least-once delivery is safe. A failure throws (5xx)
  // and the gateway retries the critical hook.
  k9o.hooks.handle("purge", async (_payload, ctx) => {
    const client = clientFor(ctx);
    await client.tables.delete(USAGE_TABLE, [{ field: "id", op: "gte", value: 0 }]);
    return { ok: true };
  });
  return k9o;
}

/** Boots the function: build the registry client, register, serve `:8081`. */
export function startOpenRouterBackground(): { stop(): void } {
  const k9o = registerOpenRouterBackground(createExtensionClient({ context: BOOT_CONTEXT }));
  return startInvokeServer(k9o.functions, { bff: k9o.bff, hooks: k9o.hooks });
}

if (import.meta.main) {
  startOpenRouterBackground();
}
