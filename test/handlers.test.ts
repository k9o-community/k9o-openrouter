import { describe, expect, spyOn, test } from "bun:test";
import { handleInfer, providerPreferences, USAGE_TABLE, type HandlerDeps } from "../src/handlers.ts";
import { OPENROUTER_CONNECTOR_ERROR_CODE, OPENROUTER_CONNECTOR_ERROR_HTTP_STATUS, OpenRouterConnectorExtensionError } from "../src/errors.ts";
import { validateMessages, validateModelAgainstAllowlist, validateModelAllowlist, isAutoRouterModel, isValidModelId, MAX_TOKENS_LIMIT } from "../src/validate.ts";
import type { AuthenticatedSender, SenderRequest } from "../src/outbound.ts";

const MODEL = "openai/gpt-4o-mini";
const COMPLETION = {
  id: "gen-1",
  model: MODEL,
  provider: "OpenAI",
  choices: [{ index: 0, message: { role: "assistant", content: "Hello." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16, cost: 0.00014 },
};

function harness(opts: { status?: number; body?: unknown; insertFails?: boolean } = {}) {
  const sent: SenderRequest[] = [];
  const rows: Record<string, unknown>[] = [];
  const sender: AuthenticatedSender = {
    async send(_role, request) {
      sent.push(request);
      return { status: opts.status ?? 200, headers: {}, body: JSON.stringify(opts.body ?? COMPLETION) };
    },
  };
  const deps: HandlerDeps = {
    tables: {
      async insert(_t, row) {
        if (opts.insertFails) throw new Error("db down");
        rows.push(row);
      },
    },
    sender,
    // The install's settings: one allowed model, which is the default. Tests that need another shape override it.
    settings: { default_model: MODEL, models_allowlist: [MODEL] },
  };
  return { deps, sent, rows };
}

const MSG = [{ role: "user", content: "Hi" }];
const withSettings = (deps: HandlerDeps, settings: NonNullable<HandlerDeps["settings"]>): HandlerDeps => ({ ...deps, settings });

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as OpenRouterConnectorExtensionError).code;
  }
  return "no-throw";
}
const errOf = (p: Promise<unknown>) => p.then(() => null, (e) => e as OpenRouterConnectorExtensionError);

describe("handleInfer max_tokens bound", () => {
  const BAD: unknown[] = [0, -1, 1.5, "10", 32769, null, 1e9, Number.MAX_SAFE_INTEGER, Infinity, NaN, true, [], {}];
  for (const bad of BAD) {
    test(`max_tokens ${JSON.stringify(bad) ?? String(bad)} is refused with 400 and reaches no upstream`, async () => {
      const h = harness();
      const e = await errOf(handleInfer({ messages: MSG, max_tokens: bad }, h.deps));
      expect(e?.code).toBe("OPENROUTER_CONNECTOR_INVALID_REQUEST");
      expect(OPENROUTER_CONNECTOR_ERROR_HTTP_STATUS[e!.code as keyof typeof OPENROUTER_CONNECTOR_ERROR_HTTP_STATUS]).toBe(400);
      expect(h.sent.length).toBe(0);
    });
  }
  for (const ok of [1, 32768]) {
    test(`max_tokens ${ok} passes`, async () => {
      const h = harness();
      expect((await handleInfer({ messages: MSG, max_tokens: ok }, h.deps)).status).toBe(200);
      expect(JSON.parse(h.sent[0]!.body!).max_tokens).toBe(ok);
    });
  }
  test("the limit constant is 32768", () => expect(MAX_TOKENS_LIMIT).toBe(32768));
});

describe("handleInfer", () => {
  test("routes to chat completions and normalises the response", async () => {
    const h = harness();
    const r = await handleInfer({ messages: MSG }, h.deps);
    expect(r.status).toBe(200);
    expect(h.sent[0]!.url).toBe("/api/v1/chat/completions");
    const sent = JSON.parse(h.sent[0]!.body!);
    expect(sent.model).toBe(MODEL);
    expect(sent.max_tokens).toBe(1024);
    expect(sent.messages).toEqual([{ role: "user", content: "Hi" }]);
    expect(sent.models).toBeUndefined(); // no model fallback list: the operator's model is the only model
    const body = r.body as Record<string, any>;
    expect(body.content).toBe("Hello.");
    expect(body.stop_reason).toBe("stop");
    expect(body.model_provenance).toEqual({ model: MODEL, requested_model: MODEL, provider: "OpenAI", via: "openrouter" });
    expect(body.usage).toEqual({ input_tokens: 11, output_tokens: 5, cost: 0.00014 });
  });

  test("model_provenance records the model OpenRouter reports, and a null provider when the response names none", async () => {
    const h = harness({ body: { ...COMPLETION, model: "openai/gpt-4o-mini-2024-07-18", provider: undefined } });
    const body = (await handleInfer({ messages: MSG }, h.deps)).body as Record<string, any>;
    expect(body.model_provenance).toEqual({ model: "openai/gpt-4o-mini-2024-07-18", requested_model: MODEL, provider: null, via: "openrouter" });
  });

  test("a system prompt becomes the first message", async () => {
    const h = harness();
    await handleInfer({ messages: MSG, system: "Be brief." }, h.deps);
    expect(JSON.parse(h.sent[0]!.body!).messages[0]).toEqual({ role: "system", content: "Be brief." });
  });

  test("a named allowed model is routed; the default applies only when none is named", async () => {
    const h = harness();
    await handleInfer({ messages: MSG, model: "anthropic/claude-3.5-haiku" }, withSettings(h.deps, { default_model: MODEL, models_allowlist: [MODEL, "anthropic/claude-3.5-haiku"] }));
    expect(JSON.parse(h.sent[0]!.body!).model).toBe("anthropic/claude-3.5-haiku");
  });

  test("model outside the allowlist is refused before any request is made", async () => {
    const h = harness();
    expect(await codeOf(handleInfer({ messages: MSG, model: "openai/gpt-5" }, h.deps))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED);
    expect(h.sent.length).toBe(0);
  });

  test("the default model must itself be in the allowlist", async () => {
    const h = harness();
    expect(await codeOf(handleInfer({ messages: MSG }, withSettings(h.deps, { default_model: "openai/gpt-5", models_allowlist: [MODEL] })))).toBe(
      OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED,
    );
    expect(h.sent.length).toBe(0);
  });

  test("openrouter/auto and every openrouter/ router id are refused even when listed, as default or as a named model", async () => {
    for (const id of ["openrouter/auto", "openrouter/bodybuilder", "openrouter/some-new-router"]) {
      expect(isAutoRouterModel(id)).toBe(true);
      const h = harness();
      expect(await codeOf(handleInfer({ messages: MSG, model: id }, withSettings(h.deps, { models_allowlist: [id, MODEL] })))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED);
      expect(await codeOf(handleInfer({ messages: MSG }, withSettings(h.deps, { default_model: id, models_allowlist: [id, MODEL] })))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED);
      expect(h.sent.length).toBe(0);
    }
    // The other listed models still route.
    const ok = harness();
    expect((await handleInfer({ messages: MSG }, withSettings(ok.deps, { default_model: MODEL, models_allowlist: ["openrouter/auto", MODEL] }))).status).toBe(200);
  });

  test("the :online variant (a web search step that sends the prompt to a further party) is refused even when listed", async () => {
    const h = harness();
    expect(isAutoRouterModel("openai/gpt-4o-mini:online")).toBe(true);
    expect(isAutoRouterModel("meta-llama/llama-3.3-70b-instruct:free")).toBe(false);
    expect(await codeOf(handleInfer({ messages: MSG, model: "openai/gpt-4o-mini:online" }, withSettings(h.deps, { models_allowlist: ["openai/gpt-4o-mini:online"] })))).toBe(
      OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED,
    );
    expect(h.sent.length).toBe(0);
  });

  test("hostile model name stays out of the error message", async () => {
    const h = harness();
    const bad = "openai/gpt‮​-x";
    const err = await errOf(handleInfer({ messages: MSG, model: bad }, h.deps));
    expect(err?.code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED);
    expect(err?.message).not.toContain(bad);
    expect(h.sent.length).toBe(0);
  });

  test("a model id never carries a URL or host: the closed grammar refuses it", () => {
    for (const bad of ["https://evil.example/m", "evil.example/m/x", "openai/gpt 4", "OpenAI/GPT", "openai", "a".repeat(129), "openai/x\r\ny", "//x", "openai/x@host"]) {
      expect([bad, isValidModelId(bad)]).toEqual([bad, false]);
    }
    for (const ok of [MODEL, "meta-llama/llama-3.3-70b-instruct:free", "mistralai/mistral-7b-instruct-v0.1"]) expect(isValidModelId(ok)).toBe(true);
  });

  test("usage metering writes ids, counts and cost only (no prompt or completion text); a metering failure does not fail inference", async () => {
    const ok = harness();
    await handleInfer({ messages: MSG }, ok.deps);
    expect(ok.rows.length).toBe(1);
    expect(Object.keys(ok.rows[0]!).sort()).toEqual(["cost_credits", "input_tokens", "model", "output_tokens", "recorded_at"]);
    expect(ok.rows[0]).toMatchObject({ model: MODEL, input_tokens: 11, output_tokens: 5, cost_credits: 0.00014 });
    expect(JSON.stringify(ok.rows[0])).not.toContain("Hello.");
    expect(USAGE_TABLE).toBe("openrouter_connector_usage");

    const bad = harness({ insertFails: true });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await handleInfer({ messages: MSG }, bad.deps)).status).toBe(200);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(errors.mock.calls[0]![0]))).toMatchObject({ event: "usage_metering_failed" });
    } finally {
      errors.mockRestore();
    }
  });

  test("a successful inference writes exactly one usage row, with a null cost when OpenRouter reports none", async () => {
    const h = harness({ body: { ...COMPLETION, usage: { prompt_tokens: 3, completion_tokens: 2 } } });
    const out = await handleInfer({ messages: MSG }, h.deps);
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ input_tokens: 3, output_tokens: 2, cost_credits: null });
    expect((out.body as any).usage).toEqual({ input_tokens: 3, output_tokens: 2 });
  });
});

describe("not configured: no built-in model, no built-in allowlist", () => {
  test("an empty or unset allowlist refuses with NOT_CONFIGURED (409) and no network I/O, whatever the body says", async () => {
    for (const settings of [undefined, {}, { models_allowlist: [] }, { models_allowlist: undefined, default_model: MODEL }, { models_allowlist: "x/y" }]) {
      const h = harness();
      const deps: HandlerDeps = { ...h.deps };
      if (settings === undefined) delete deps.settings;
      else deps.settings = settings as NonNullable<HandlerDeps["settings"]>;
      const err = await errOf(handleInfer({ messages: MSG, models_allowlist: [MODEL], model: MODEL }, deps));
      expect(err?.code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.NOT_CONFIGURED);
      expect(err?.httpStatus).toBe(409);
      expect(err?.message).toContain("models_allowlist");
      expect(h.sent.length).toBe(0);
      expect(h.rows.length).toBe(0);
    }
    expect(OPENROUTER_CONNECTOR_ERROR_HTTP_STATUS[OPENROUTER_CONNECTOR_ERROR_CODE.NOT_CONFIGURED]).toBe(409);
  });

  test("a call that names no model while default_model is unset refuses with NOT_CONFIGURED and names the setting, never a value", async () => {
    const h = harness();
    const err = await errOf(handleInfer({ messages: MSG }, withSettings(h.deps, { models_allowlist: [MODEL] })));
    expect(err?.code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.NOT_CONFIGURED);
    expect(err?.message).toContain("default_model");
    expect(err?.message).not.toContain(MODEL);
    expect(JSON.stringify(err?.context)).not.toContain(MODEL);
    expect(h.sent.length).toBe(0);
    // A call that names an allowed model does not need the default.
    expect((await handleInfer({ messages: MSG, model: MODEL }, withSettings(h.deps, { models_allowlist: [MODEL] }))).status).toBe(200);
  });
});

describe("settings never come from the request body (one test per setting)", () => {
  test("models_allowlist: a body that allow-lists a model does not let it through", async () => {
    const h = harness();
    expect(await codeOf(handleInfer({ messages: MSG, model: "openai/gpt-5", models_allowlist: ["openai/gpt-5"] }, h.deps))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED);
    expect(h.sent.length).toBe(0);
  });
  test("models_allowlist: a body cannot empty the installed list or supply a missing one", async () => {
    const e = harness();
    expect((await handleInfer({ messages: MSG, models_allowlist: [] }, e.deps)).status).toBe(200);
    const none = harness();
    expect(await codeOf(handleInfer({ messages: MSG, models_allowlist: [MODEL], model: MODEL }, { ...none.deps, settings: {} }))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.NOT_CONFIGURED);
  });
  test("default_model: a body default_model does not change the routed model, and cannot supply a missing one", async () => {
    const d = harness();
    await handleInfer({ messages: MSG, default_model: "openai/gpt-5" }, d.deps);
    expect(JSON.parse(d.sent[0]!.body!).model).toBe(MODEL);
    const u = harness();
    expect(await codeOf(handleInfer({ messages: MSG, default_model: MODEL }, withSettings(u.deps, { models_allowlist: [MODEL] })))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.NOT_CONFIGURED);
  });
  test("deny_prompt_collection: a body value cannot turn the request off", async () => {
    const h = harness();
    await handleInfer({ messages: MSG, deny_prompt_collection: false, provider: { data_collection: "allow" } }, h.deps);
    expect(JSON.parse(h.sent[0]!.body!).provider.data_collection).toBe("deny");
  });
  test("require_zero_retention: a body value cannot turn the request on, and cannot turn an installed one off", async () => {
    const on = harness();
    await handleInfer({ messages: MSG, require_zero_retention: true, provider: { zdr: true } }, on.deps);
    expect("zdr" in JSON.parse(on.sent[0]!.body!).provider).toBe(false);
    const off = harness();
    await handleInfer({ messages: MSG, require_zero_retention: false }, withSettings(off.deps, { default_model: MODEL, models_allowlist: [MODEL], require_zero_retention: true }));
    expect(JSON.parse(off.sent[0]!.body!).provider.zdr).toBe(true);
  });
  test("allow_provider_fallback: a body value, provider object or models list cannot allow fallback", async () => {
    const h = harness();
    await handleInfer({ messages: MSG, allow_provider_fallback: true, models: ["openai/gpt-5"], provider: { allow_fallbacks: true, order: ["x"] } }, h.deps);
    const sent = JSON.parse(h.sent[0]!.body!);
    expect(sent.provider).toEqual({ data_collection: "deny", allow_fallbacks: false });
    expect(sent.models).toBeUndefined();
    expect(sent.plugins).toBeUndefined();
  });
  test("a stored or body field named audit_inference_enabled is ignored: the connector writes no audit events", async () => {
    const h = harness();
    const out = await handleInfer(
      { messages: MSG, audit_inference_enabled: true },
      withSettings(h.deps, { default_model: MODEL, models_allowlist: [MODEL], audit_inference_enabled: true } as never),
    );
    expect(out.status).toBe(200);
    expect(JSON.stringify(out.body)).not.toContain("audit");
  });
});

describe("routing requests sent to OpenRouter", () => {
  test("defaults: ask for providers that do not collect prompts, no zero-retention, no provider fallback", () => {
    expect(providerPreferences(undefined)).toEqual({ data_collection: "deny", allow_fallbacks: false });
    expect(providerPreferences({})).toEqual({ data_collection: "deny", allow_fallbacks: false });
  });
  test("each setting maps to its OpenRouter provider field", () => {
    expect(providerPreferences({ deny_prompt_collection: false })).toEqual({ data_collection: "allow", allow_fallbacks: false });
    expect(providerPreferences({ require_zero_retention: true })).toEqual({ data_collection: "deny", zdr: true, allow_fallbacks: false });
    expect(providerPreferences({ allow_provider_fallback: true })).toEqual({ data_collection: "deny", allow_fallbacks: true });
  });
  test("the provider object rides on every request", async () => {
    const h = harness();
    await handleInfer({ messages: MSG }, withSettings(h.deps, { default_model: MODEL, models_allowlist: [MODEL], require_zero_retention: true, allow_provider_fallback: true }));
    expect(JSON.parse(h.sent[0]!.body!).provider).toEqual({ data_collection: "deny", zdr: true, allow_fallbacks: true });
  });
  test("no compliant provider: 422, one request only, never retried with looser settings", async () => {
    const cases: [number, string][] = [
      [503, "There is no available model provider that meets your routing requirements"],
      [404, "No endpoints found matching your data policy"],
    ];
    for (const [status, message] of cases) {
      const h = harness({ status, body: { error: { code: status, message } } });
      const err = await errOf(handleInfer({ messages: MSG }, h.deps));
      expect(err?.code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.NO_COMPLIANT_PROVIDER);
      expect(err?.httpStatus).toBe(422);
      expect(h.sent).toHaveLength(1);
      expect(h.rows).toHaveLength(0);
    }
  });
  test("an overloaded-provider 503 and a plain 404 are not reported as a routing refusal", async () => {
    for (const status of [503, 404]) {
      const h = harness({ status, body: { error: { message: "Provider overloaded" } } });
      expect(await codeOf(handleInfer({ messages: MSG }, h.deps))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_ERROR);
    }
  });
});

describe("error mapping", () => {
  test("an OpenRouter 408 or 504 is the stable timeout code with no upstream text", async () => {
    for (const status of [408, 504]) {
      const h = harness({ status, body: { error: { message: "UPSTREAM-SECRET-TEXT" } } });
      const err = await errOf(handleInfer({ messages: MSG }, h.deps));
      expect(err?.code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_TIMEOUT);
      expect(err?.httpStatus).toBe(504);
      expect(JSON.stringify([err?.message, err?.context])).not.toContain("UPSTREAM-SECRET-TEXT");
      expect(h.rows.length).toBe(0);
    }
  });
  test("a rejected key (401) is API_KEY_INVALID, the same code pattern the other model connectors use", async () => {
    const err = await errOf(handleInfer({ messages: MSG }, harness({ status: 401, body: {} }).deps));
    expect(err?.code).toBe("OPENROUTER_CONNECTOR_API_KEY_INVALID");
    expect(err?.httpStatus).toBe(502);
  });
  test("429 and 402 (credit exhausted) are the OpenRouter quota error, never K9O_OUT_OF_TOKENS", async () => {
    for (const status of [429, 402]) {
      const code = await codeOf(handleInfer({ messages: MSG }, harness({ status, body: {} }).deps));
      expect(code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.QUOTA_EXCEEDED);
      expect(code).not.toContain("OUT_OF_TOKENS");
    }
  });
  test("with no sender injected the production default refuses and nothing is metered", async () => {
    const h = harness();
    delete (h.deps as { sender?: unknown }).sender;
    expect(await codeOf(handleInfer({ messages: MSG }, h.deps))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.CREDENTIAL_BROKER_UNAVAILABLE);
    expect(h.rows.length).toBe(0);
  });
});

describe("validation", () => {
  test("allowlist must be a non-empty array of valid vendor/model ids", () => {
    expect(() => validateModelAllowlist([])).toThrow(OpenRouterConnectorExtensionError);
    expect(() => validateModelAllowlist(["", "x"])).toThrow(OpenRouterConnectorExtensionError);
    expect(() => validateModelAllowlist(["bare-model"])).toThrow(OpenRouterConnectorExtensionError);
    expect(validateModelAllowlist([` ${MODEL} `])).toEqual([MODEL]);
  });
  test("messages: roles and content type", () => {
    expect(() => validateMessages([])).toThrow(OpenRouterConnectorExtensionError);
    expect(() => validateMessages([{ role: "tool", content: "x" }])).toThrow(OpenRouterConnectorExtensionError);
    expect(() => validateMessages([{ role: "user", content: 5 }])).toThrow(OpenRouterConnectorExtensionError);
    expect(() => validateMessages(["x"])).toThrow(OpenRouterConnectorExtensionError);
  });
  test("allowlist membership", () => {
    expect(validateModelAgainstAllowlist("a/b", ["a/b", "c/d"])).toBe("a/b");
  });
});
