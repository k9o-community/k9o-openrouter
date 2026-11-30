import { describe, expect, test } from "bun:test";
import { createExtensionClient, KError } from "@k9o/extension-runtime";
import { OpenRouterConnectorExtensionError, OPENROUTER_CONNECTOR_ERROR_CODE } from "../src/errors.ts";
import {
  PATH_INFER,
  PATH_USAGE,
  errorResponse,
  registerOpenRouterBackground,
  type ClientFactory,
  type DispatchClient,
} from "../src/background.ts";

const CTX = { kind: "bff", client: { pluginToken: "t", baseUrl: "https://gw.invalid", projectId: "p", projectSlug: "proj" } };
const MSG = [{ role: "user", content: "Hi" }];
const COMPLETION = {
  model: "openai/gpt-4o-mini",
  choices: [{ message: { role: "assistant", content: "Hello." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 11, completion_tokens: 5 },
};

type Sent = { role: string; request: { method: string; url: string; headers?: Record<string, string>; body?: string } };

function fake(opts: { send?: DispatchClient["credentials"]["send"]; settings?: DispatchClient["readSettings"]; stored?: Record<string, unknown>[] } = {}) {
  const sent: Sent[] = [];
  const rows: Record<string, unknown>[] = [];
  const deleted: { table: string; filter: unknown }[] = [];
  const factoryCtx: unknown[] = [];
  const queried: { table: string; filter: unknown; opts: unknown }[] = [];
  const stored: Record<string, unknown>[] = opts.stored ?? [];
  const client: DispatchClient = {
    readSettings: opts.settings ?? (async () => ({ default_model: "openai/gpt-4o-mini", models_allowlist: ["openai/gpt-4o-mini"] })),
    tables: {
      async insert(_t, row) {
        rows.push(row);
      },
      async query(table, filter, qopts) {
        queried.push({ table, filter, opts: qopts });
        return { rows: stored, cursor: null };
      },
      async delete(table, filter) {
        deleted.push({ table, filter });
      },
    },
    credentials: {
      send:
        opts.send ??
        (async (role, request) => {
          sent.push({ role, request });
          return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(COMPLETION)) };
        }),
    },
  };
  const factory: ClientFactory = (ctx) => {
    factoryCtx.push(ctx);
    return client;
  };
  const k9o = registerOpenRouterBackground(
    createExtensionClient({
      context: { pluginToken: "b", baseUrl: "https://b.invalid", projectId: "b", projectSlug: "b", extensionSlug: "openrouter" },
    }),
    factory,
  );
  const usage = (query: Record<string, string | string[]> = {}) =>
    k9o.bff.dispatch({ path: PATH_USAGE, params: {}, method: "GET", query, headers: {}, body: null }, CTX);
  const infer = (body: unknown) =>
    k9o.bff.dispatch({ path: PATH_INFER, params: {}, method: "POST", query: {}, headers: {}, body }, CTX);
  return { k9o, infer, usage, queried, sent, rows, deleted, factoryCtx };
}

describe("dispatch reaches the handlers", () => {
  test("POST /infer sends through credentials.send under the openrouter-api role and returns the normalised completion", async () => {
    const f = fake();
    const res = await f.infer({ messages: MSG });
    expect(res.status).toBe(200);
    expect((res.body as { content: string }).content).toBe("Hello.");
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.role).toBe("openrouter-api");
    expect(f.sent[0]!.request.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(f.sent[0]!.request.method).toBe("POST");
    // the request carries no credential header: the platform attaches it
    expect(JSON.stringify(f.sent[0]!.request.headers)).not.toMatch(/authorization/i);
    expect(f.rows).toHaveLength(1);
  });

  test("the client is built from THIS dispatch's frame context", async () => {
    const f = fake();
    await f.infer({ messages: MSG });
    expect((f.factoryCtx[0] as { client: { pluginToken: string } }).client.pluginToken).toBe("t");
  });

  test("the purge hook deletes the usage rows, and again on a redelivery", async () => {
    const f = fake();
    for (let i = 0; i < 2; i++) {
      await f.k9o.hooks.dispatch("purge", { event: "purge", extensionId: "e", projectId: "p" }, { ...CTX, kind: "hook" });
    }
    expect(f.deleted).toHaveLength(2);
    expect(f.deleted[0]!.table).toBe("openrouter_connector_usage");
  });

  test("a path nobody registered is a 404, not a handler", async () => {
    const f = fake();
    const res = await f.k9o.bff.dispatch({ path: "/nope", params: {}, method: "GET", query: {}, headers: {}, body: null }, CTX);
    expect(res.status).toBe(404);
  });
});

describe("settings come from the install, never the body", () => {
  test("the allowlist in a /infer body is ignored; the installed one decides", async () => {
    const f = fake({ settings: async () => ({ default_model: "openai/gpt-4o-mini", models_allowlist: ["openai/gpt-4o-mini"] }) });
    const refused = await f.infer({ messages: MSG, model: "gpt-5", models_allowlist: ["gpt-5"] });
    expect(refused.status).toBe(403);
    expect((refused.body as { code: string }).code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED);
    expect(f.sent).toHaveLength(0);
    const ok = await f.infer({ messages: MSG });
    expect(ok.status).toBe(200);
  });

  test("no installed allowlist is a 409 NOT_CONFIGURED, and nothing is sent or stored", async () => {
    for (const settings of [{}, { models_allowlist: [] }]) {
      const f = fake({ settings: async () => settings });
      const res = await f.infer({ messages: MSG, models_allowlist: ["openai/gpt-4o-mini"] });
      expect(res.status).toBe(409);
      expect((res.body as { code: string }).code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.NOT_CONFIGURED);
      expect(f.sent).toHaveLength(0);
      expect(f.rows).toHaveLength(0);
    }
  });

  test("settings that cannot be read are a 503 and nothing is sent", async () => {
    const f = fake({
      settings: async () => {
        throw new OpenRouterConnectorExtensionError(OPENROUTER_CONNECTOR_ERROR_CODE.SETTINGS_UNAVAILABLE, "m");
      },
    });
    const res = await f.infer({ messages: MSG });
    expect(res.status).toBe(503);
    expect((res.body as { code: string }).code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.SETTINGS_UNAVAILABLE);
    expect(f.sent).toHaveLength(0);
  });
});

describe("a timeout is a stable 504 with no upstream text", () => {
  const SECRET = "UPSTREAM-DETAIL-sk-xyz";
  test("a platform timeout code, an abort and an upstream 504 all answer the same body", async () => {
    const throwers: (() => Promise<never>)[] = [
      async () => { throw new KError("K9O_UPSTREAM_TIMEOUT", SECRET, { detail: SECRET }, null); },
      async () => { throw Object.assign(new Error(SECRET), { name: "TimeoutError" }); },
      async () => { throw Object.assign(new Error(SECRET), { name: "AbortError" }); },
    ];
    const bodies: unknown[] = [];
    for (const send of throwers) {
      const f = fake({ send });
      const res = await f.infer({ messages: MSG });
      expect(res.status).toBe(504);
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
      bodies.push(res.body);
    }
    const up = await fake({ send: async () => ({ status: 504, headers: {}, body: new TextEncoder().encode(SECRET) }) }).infer({ messages: MSG });
    expect(up.status).toBe(504);
    expect(JSON.stringify(up.body)).not.toContain(SECRET);
    bodies.push(up.body);
    for (const b of bodies) expect((b as { code: string }).code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_TIMEOUT);
  });
});

describe("GET /usage", () => {
  test("sums the stored rows, per model, and says nothing it did not read", async () => {
    const f = fake({
      stored: [
        { model: "openai/gpt-4o-mini", input_tokens: 10, output_tokens: 4, cost_credits: "0.1500000000" },
        { model: "openai/gpt-4o-mini", input_tokens: "5", output_tokens: 1, cost_credits: 0.1 },
        { model: "openai/o3-mini", input_tokens: 100, output_tokens: 50, cost_credits: null },
      ],
    });
    const res = await f.usage({ since: "2026-11-01T00:00:00Z" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      window: { since: "2026-11-01T00:00:00.000Z", until: null },
      totals: { requests: 3, input_tokens: 115, output_tokens: 55, cost: 0.25 },
      by_model: [
        { model: "openai/gpt-4o-mini", requests: 2, input_tokens: 15, output_tokens: 5, cost: 0.25 },
        { model: "openai/o3-mini", requests: 1, input_tokens: 100, output_tokens: 50, cost: 0 },
      ],
      complete: true,
    });
    expect(f.queried[0]!.table).toBe("openrouter_connector_usage");
    // never the prompt or completion: only the four metering columns are selected
    expect((f.queried[0]!.opts as { select: string[] }).select).toEqual(["model", "input_tokens", "output_tokens", "cost_credits"]);
  });

  test("no stored rows report zero requests because none are stored, not an estimate", async () => {
    const res = await fake().usage();
    expect((res.body as { totals: unknown }).totals).toEqual({ requests: 0, input_tokens: 0, output_tokens: 0, cost: 0 });
  });

  test("a malformed window bound is a 400 naming the field, never echoed", async () => {
    const f = fake();
    const res = await f.usage({ since: "yesterday-SECRET" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
    expect((res.body as { context: { field: string } }).context.field).toBe("since");
    expect(f.queried).toHaveLength(0);
  });

  test("a read that stops at the page cap says it is not complete", async () => {
    const f = fake();
    const k9o = registerOpenRouterBackground(f.k9o, () => ({
      tables: { insert: async () => {}, delete: async () => {}, query: async () => ({ rows: [{ model: "m", input_tokens: 1, output_tokens: 1 }], cursor: "more" }) },
      credentials: { send: async () => { throw new Error("unused"); } },
      readSettings: async () => ({}),
    }));
    const res = await k9o.bff.dispatch({ path: PATH_USAGE, params: {}, method: "GET", query: {}, headers: {}, body: null }, CTX);
    expect((res.body as { complete: boolean; totals: { requests: number } }).complete).toBe(false);
    expect((res.body as { totals: { requests: number } }).totals.requests).toBe(20);
  });
});

describe("400 validation names the field, never the value", () => {
  const SECRET = "sk-should-never-be-echoed";
  const cases: [string, unknown, string][] = [
    ["no messages", { messages: [] }, "messages"],
    ["bad role", { messages: [{ role: SECRET, content: "x" }] }, "messages[].role"],
    ["non-string content", { messages: [{ role: "user", content: 5 }] }, "messages[].content"],
    ["missing body", null, "messages"],
  ];
  for (const [name, body, field] of cases) {
    test(name, async () => {
      const f = fake();
      const res = await f.infer(body);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
      expect((res.body as { context: { field: string } }).context.field).toBe(field);
      expect(f.sent).toHaveLength(0);
    });
  }

  test("a model outside the allowlist is 403 and nothing is sent", async () => {
    const f = fake();
    const res = await f.infer({ messages: MSG, model: "gpt-x" });
    expect(res.status).toBe(403);
    expect((res.body as { code: string }).code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.MODEL_NOT_ALLOWED);
    expect(f.sent).toHaveLength(0);
  });
});

describe("refusals reach the caller as the route gave them", () => {
  const refusal = (code: string, context: Record<string, unknown> = {}) =>
    async () => {
      throw new KError(code, "refused by the platform", context, null);
    };

  for (const [code, status] of [
    ["K9O_EXTENSION_PERMISSION_DENIED", 403],
    ["K9O_RATE_LIMITED", 429],
    ["K9O_ACCESS_DENIED", 403],
    ["K9O_INVALID_FIELD_VALUE", 400],
    ["K9O_UPSTREAM_UNAVAILABLE", 502],
  ] as const) {
    test(`${code} keeps its code, message and context at ${status}`, async () => {
      const f = fake({ send: refusal(code, { role: "openrouter-api" }) });
      const res = await f.infer({ messages: MSG });
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ code, message: "refused by the platform", context: { role: "openrouter-api" } });
      expect(f.rows).toHaveLength(0);
    });
  }

  test("an unknown platform code is a 502 with its own code, not rewritten", async () => {
    const f = fake({ send: refusal("K9O_SOMETHING_NEW") });
    const res = await f.infer({ messages: MSG });
    expect(res.status).toBe(502);
    expect((res.body as { code: string }).code).toBe("K9O_SOMETHING_NEW");
  });

  test("OpenRouter answering 401 and 429 keep their connector codes", async () => {
    for (const [status, code, http] of [
      [401, "OPENROUTER_CONNECTOR_API_KEY_INVALID", 502],
      [429, "OPENROUTER_CONNECTOR_QUOTA_EXCEEDED", 429],
    ] as const) {
      const f = fake({ send: async () => ({ status, headers: {}, body: new Uint8Array() }) });
      const res = await f.infer({ messages: MSG });
      expect(res.status).toBe(http);
      expect((res.body as { code: string }).code).toBe(code);
    }
  });

  test("a bug (neither a connector nor a platform error) is not swallowed into a 200 or an envelope", async () => {
    const f = fake({ send: async () => { throw new TypeError("boom"); } });
    await expect(f.infer({ messages: MSG })).rejects.toThrow("boom");
    expect(() => errorResponse(new Error("x"))).toThrow("x");
  });

  test("a connector error keeps its own status", () => {
    const r = errorResponse(new OpenRouterConnectorExtensionError(OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_ERROR, "m", { status: 500 }));
    expect(r.status).toBe(502);
  });

  test("a failing purge delete propagates so the gateway retries", async () => {
    const f = fake();
    const k9o = registerOpenRouterBackground(f.k9o, () => ({
      tables: { insert: async () => {}, query: async () => ({ rows: [], cursor: null }), delete: async () => { throw new Error("db down"); } },
      credentials: { send: async () => { throw new Error("unused"); } },
      readSettings: async () => ({}),
    }));
    await expect(k9o.hooks.dispatch("purge", { event: "purge", extensionId: "e", projectId: "p" }, { ...CTX, kind: "hook" })).rejects.toThrow("db down");
  });
});
