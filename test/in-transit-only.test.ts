import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createExtensionClient } from "@k9o/extension-runtime";
import { handleInfer, type HandlerDeps } from "../src/handlers.ts";
import { registerOpenRouterBackground, type DispatchClient, PATH_INFER } from "../src/background.ts";
import type { AuthenticatedSender } from "../src/outbound.ts";

/**
 * Prompts and completions are in transit only: the connector does not inspect, classify, log or store a prompt or a
 * completion, in the usage table, an audit event, an error message or anywhere else.
 */
const PROMPT = "PROMPT-SENTINEL-4f3a ssn 078-05-1120 jane@example.org";
const SYSTEM = "SYSTEM-SENTINEL-91cc";
const COMPLETION = "COMPLETION-SENTINEL-77be";
const MODEL = "openai/gpt-4o-mini";
const settings = { default_model: MODEL, models_allowlist: [MODEL] };

const upstream = (status: number, body: unknown): AuthenticatedSender => ({
  async send() {
    return { status, headers: {}, body: typeof body === "string" ? body : JSON.stringify(body) };
  },
});
const ok = {
  model: MODEL,
  choices: [{ message: { role: "assistant", content: COMPLETION }, finish_reason: "stop" }],
  usage: { prompt_tokens: 9, completion_tokens: 4, cost: 0.1 },
};
const SENTINELS = [PROMPT, SYSTEM, COMPLETION, "SENTINEL", "078-05-1120", "jane@example.org"];
const leaks = (v: unknown) => SENTINELS.some((s) => JSON.stringify(v).includes(s));

describe("prompts and completions are in transit only", () => {
  test("the usage row holds no prompt or completion text", async () => {
    const rows: Record<string, unknown>[] = [];
    const deps: HandlerDeps = { tables: { async insert(_t, r) { rows.push(r); } }, sender: upstream(200, ok), settings };
    await handleInfer({ system: SYSTEM, messages: [{ role: "user", content: PROMPT }] }, deps);
    expect(rows).toHaveLength(1);
    expect(leaks(rows)).toBe(false);
  });

  test("a failed usage write logs a line with no prompt, completion or row text", async () => {
    const deps: HandlerDeps = {
      tables: { async insert() { throw Object.assign(new Error(`insert failed near ${PROMPT} ${COMPLETION}`), { code: "DB" }); } },
      sender: upstream(200, ok),
      settings,
    };
    const err = spyOn(console, "error").mockImplementation(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await handleInfer({ system: SYSTEM, messages: [{ role: "user", content: PROMPT }] }, deps)).status).toBe(200);
      expect(err).toHaveBeenCalledTimes(1);
      expect(leaks([err.mock.calls, log.mock.calls, warn.mock.calls])).toBe(false);
    } finally {
      err.mockRestore();
      log.mockRestore();
      warn.mockRestore();
    }
  });

  test("no error message or context carries prompt, system or completion text, whatever OpenRouter's error body echoes", async () => {
    const echo = { error: { code: 403, message: `flagged: ${PROMPT}`, metadata: { flagged_input: PROMPT, reasons: [COMPLETION] } } };
    const cases: [number, unknown][] = [
      [400, echo], [401, echo], [402, echo], [403, echo], [404, echo], [408, echo], [429, echo], [500, echo], [502, echo], [503, echo], [504, echo],
      [404, { error: { message: `No endpoints found matching your data policy ${PROMPT}` } }],
      [503, { error: { message: `There is no available model provider that meets your routing requirements ${PROMPT}` } }],
      [200, `not json ${PROMPT}`],
      [200, `[${JSON.stringify(PROMPT)}]`],
    ];
    for (const [status, body] of cases) {
      const deps: HandlerDeps = { tables: { async insert() {} }, sender: upstream(status, body), settings };
      const e = await handleInfer({ system: SYSTEM, messages: [{ role: "user", content: PROMPT }] }, deps).then(
        () => null,
        (x) => x as Error & { context?: unknown },
      );
      expect([status, e?.name]).toEqual([status, "OpenRouterConnectorExtensionError"]);
      expect([status, leaks([e?.message, e?.context])]).toEqual([status, false]);
    }
  });

  test("a malformed request is reported by position, never by content", async () => {
    const deps: HandlerDeps = { tables: { async insert() {} }, sender: upstream(200, ok), settings };
    for (const messages of [[{ role: "tool", content: PROMPT }], [{ role: "user", content: { text: PROMPT } }], [PROMPT]]) {
      const e = await handleInfer({ messages }, deps).then(
        () => null,
        (x) => x as Error & { context?: unknown },
      );
      expect(e).not.toBeNull();
      expect(leaks([e?.message, e?.context])).toBe(false);
    }
  });

  test("through the dispatch: a refusal answer carries no prompt text and nothing is stored", async () => {
    const rows: Record<string, unknown>[] = [];
    const client: DispatchClient = {
      readSettings: async () => settings,
      tables: {
        async insert(_t, r) {
          rows.push(r);
        },
        async query() {
          return { rows: [], cursor: null };
        },
        async delete() {},
      },
      credentials: { send: async () => ({ status: 429, headers: {}, body: new TextEncoder().encode(JSON.stringify({ error: { message: PROMPT } })) }) },
    };
    const k9o = registerOpenRouterBackground(
      createExtensionClient({ context: { pluginToken: "b", baseUrl: "https://b.invalid", projectId: "b", projectSlug: "b", extensionSlug: "openrouter" } }),
      () => client,
    );
    const ctx = { kind: "bff", client: { pluginToken: "t", baseUrl: "https://gw.invalid", projectId: "p", projectSlug: "proj" } };
    const res = await k9o.bff.dispatch(
      { path: PATH_INFER, params: {}, method: "POST", query: {}, headers: {}, body: { system: SYSTEM, messages: [{ role: "user", content: PROMPT }] } },
      ctx,
    );
    expect(res.status).toBe(429);
    expect(leaks(res.body)).toBe(false);
    expect(rows).toHaveLength(0);
  });

  const SRC = join(import.meta.dir, "..", "src");
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : n.endsWith(".ts") ? [join(d, n)] : []));

  test("source: the only console call is the metering-failure line, and it never reads a message or body", () => {
    const calls: string[] = [];
    for (const f of walk(SRC)) for (const m of readFileSync(f, "utf8").matchAll(/console\.\w+\(/g)) calls.push(`${f.slice(SRC.length)}:${m[0]}`);
    expect(calls).toEqual(["/handlers.ts:console.error("]);
    const handlers = readFileSync(join(SRC, "handlers.ts"), "utf8");
    const line = handlers.slice(handlers.indexOf("function reportUsageFailure"), handlers.indexOf("function notConfigured"));
    expect(line).not.toMatch(/\.message|body|messages|content/);
  });

  test("source: no audit call, no audit setting: the connector writes no audit events", () => {
    for (const f of walk(SRC)) expect([f, /audit/i.test(readFileSync(f, "utf8"))]).toEqual([f, false]);
    expect(/audit/i.test(readFileSync(join(import.meta.dir, "..", "manifest.ts"), "utf8"))).toBe(false);
  });
});
