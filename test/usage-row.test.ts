/**
 * The usage row is the connector's only metering. An earlier bug called tables.upsert with an empty
 * conflictTarget; the SDK refused it, the catch swallowed it, and no row was ever written while every
 * other test stayed green. These tests run a real POST /infer through the SDK's own client against a
 * mock gateway that STORES rows and enforces the table contract, then read the row back.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createExtensionClient } from "@k9o/extension-runtime";
import { PATH_INFER, registerOpenRouterBackground } from "../src/background.ts";
import { readOperatorSettings } from "../src/settings.ts";

const SLUG = "openrouter";
const TABLE = "openrouter_connector_usage";
const BASE = `/@proj/extensions/${SLUG}`;
const ctx = { kind: "bff", client: { pluginToken: "tok", baseUrl: "https://gw.invalid", projectId: "p1", projectSlug: "proj" } };
const boot = () =>
  createExtensionClient({ context: { pluginToken: "boot", baseUrl: "https://boot.invalid", projectId: "b", projectSlug: "b", extensionSlug: SLUG } });
const b64 = (s: string) => Buffer.from(s).toString("base64");
const UPSTREAM = {
  model: "openai/gpt-4o-mini",
  choices: [{ message: { role: "assistant", content: "Hello." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 11, completion_tokens: 7 },
};

/** Columns a client may write, read from the shipped migration (id is BIGSERIAL: the database assigns it). */
const migration = readFileSync(new URL("../migrations/001_init.up.sql", import.meta.url), "utf8");
const body = migration.slice(migration.indexOf("(", migration.indexOf("CREATE TABLE")), migration.indexOf(");"));
const COLUMNS = [...body.matchAll(/^\s{2}(\w+)\s+(\w+)/gm)].map((m) => ({ name: m[1]!, type: m[2]! }));
const WRITABLE = COLUMNS.filter((c) => c.name !== "id").map((c) => c.name);
const UNIQUE_KEYS = [["id"]]; // the only unique key the migration declares

/** A mock gateway behind the SDK's transport: stores rows; refuses what the real gateway/SDK contract refuses. */
function gateway(opts: { failInsert?: boolean } = {}) {
  const rows: Record<string, unknown>[] = [];
  const paths: string[] = [];
  const refuse = (code: string, message: string, status = 400) =>
    Response.json({ code, message, context: {}, recommendation: null }, { status });
  const fetchFn = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    paths.push(path);
    const req = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    if (path === `${BASE}/config`) {
      return Response.json({ data: { values: { models_allowlist: ["openai/gpt-4o-mini"], default_model: ["openai/gpt-4o-mini"] }, revision: 1 } });
    }
    if (path === `${BASE}/credentials/openrouter-api/send`) {
      return Response.json({ data: { status: 200, headers: {}, body: b64(JSON.stringify(UPSTREAM)), bodyEncoding: "base64" } });
    }
    const m = path.match(new RegExp(`^${BASE}/tables/([^/]+)/(insert|upsert)$`));
    if (m) {
      if (m[1] !== TABLE) return refuse("K9O_INVALID_FIELD_VALUE", `unknown table ${m[1]}`);
      if (opts.failInsert) return refuse("K9O_UPSTREAM_UNAVAILABLE", "db down", 503);
      if (m[2] === "upsert") {
        const target = req["conflictTarget"];
        if (!Array.isArray(target) || target.length === 0) return refuse("K9O_INVALID_FIELD_VALUE", "conflictTarget is required");
        if (!UNIQUE_KEYS.some((k) => k.length === target.length && k.every((c) => target.includes(c)))) {
          return refuse("K9O_INVALID_FIELD_VALUE", "conflictTarget is not a UNIQUE or PRIMARY KEY constraint");
        }
      }
      const values = req["values"] as Record<string, unknown> | undefined;
      if (values === undefined || values === null || typeof values !== "object") return refuse("K9O_INVALID_FIELD_VALUE", "values required");
      for (const key of Object.keys(values)) {
        if (!WRITABLE.includes(key)) return refuse("K9O_INVALID_FIELD_VALUE", `unknown column ${key}`);
      }
      if (typeof values["model"] !== "string") return refuse("K9O_INVALID_FIELD_VALUE", "model is NOT NULL TEXT");
      for (const c of ["input_tokens", "output_tokens"]) {
        if (c in values && !Number.isInteger(values[c])) return refuse("K9O_INVALID_FIELD_VALUE", `${c} is BIGINT`);
      }
      if ("recorded_at" in values && Number.isNaN(Date.parse(String(values["recorded_at"])))) {
        return refuse("K9O_INVALID_FIELD_VALUE", "recorded_at is TIMESTAMPTZ");
      }
      rows.push({ id: rows.length + 1, input_tokens: 0, output_tokens: 0, ...values });
      return Response.json({ data: { rows: [], rowCount: 1 } });
    }
    return refuse("NO_ROUTE", path, 404);
  }) as unknown as typeof fetch;
  return { fetchFn, rows, paths };
}

const infer = (gw: ReturnType<typeof gateway>, reqBody: unknown) =>
  registerOpenRouterBackground(boot(), (c) =>
    Object.assign(createExtensionClient({ context: { ...c.client, extensionSlug: SLUG } as never, fetchFn: gw.fetchFn }), {
      readSettings: () =>
        readOperatorSettings({ baseUrl: c.client.baseUrl!, projectSlug: c.client.projectSlug!, extensionSlug: SLUG, pluginToken: c.client.pluginToken!, fetchFn: gw.fetchFn }),
    }) as never,
  ).bff.dispatch({ path: PATH_INFER, params: {}, method: "POST", query: {}, headers: {}, body: reqBody }, ctx as never);

const MSGS = [{ role: "user", content: "hi" }];

describe("POST /infer writes one usage row", () => {
  let errors: ReturnType<typeof spyOn>;
  beforeEach(() => {
    errors = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  test("a successful inference leaves exactly one row with the model and the token counts", async () => {
    const gw = gateway();
    const before = Date.now();
    const out = await infer(gw, { messages: MSGS, max_tokens: 50 });
    expect(out.status).toBe(200);
    expect(gw.rows).toHaveLength(1);
    const row = gw.rows[0]!;
    expect(row["model"]).toBe("openai/gpt-4o-mini");
    expect(row["input_tokens"]).toBe(11);
    expect(row["output_tokens"]).toBe(7);
    const at = Date.parse(String(row["recorded_at"]));
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
    expect(Object.keys(row).sort()).toEqual(["cost_credits", "id", "input_tokens", "model", "output_tokens", "recorded_at"]);
    expect(errors).not.toHaveBeenCalled();
  });

  test("two inferences leave two rows (one per request, no key to collide on)", async () => {
    const gw = gateway();
    await infer(gw, { messages: MSGS });
    await infer(gw, { messages: MSGS });
    expect(gw.rows).toHaveLength(2);
  });

  test("the mock enforces the contract: an upsert with an empty conflictTarget, or an unknown column, stores nothing", async () => {
    const gw = gateway();
    const k9o = createExtensionClient({
      context: { pluginToken: "tok", baseUrl: "https://gw.invalid", projectId: "p1", projectSlug: "proj", extensionSlug: SLUG },
      fetchFn: gw.fetchFn,
    });
    expect(() => k9o.tables.upsert(TABLE, { model: "m" }, { conflictTarget: [] })).toThrow(/conflictTarget/);
    await expect(k9o.tables.insert(TABLE, { model: "m", not_a_column: 1 })).rejects.toMatchObject({ code: "K9O_INVALID_FIELD_VALUE" });
    await expect(k9o.tables.upsert(TABLE, { model: "m" }, { conflictTarget: ["model"] })).rejects.toMatchObject({ code: "K9O_INVALID_FIELD_VALUE" });
    expect(gw.rows).toHaveLength(0);
  });
});

describe("a usage write that fails", () => {
  test("still returns the inference result and leaves a structured error line naming the failure, with no request content", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const gw = gateway({ failInsert: true });
      const out = await infer(gw, { messages: [{ role: "user", content: "SECRET-PROMPT-TEXT" }] });
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({ content: "Hello." });
      expect(gw.rows).toHaveLength(0);
      expect(errors).toHaveBeenCalledTimes(1);
      const line = String(errors.mock.calls[0]![0]);
      expect(JSON.parse(line)).toMatchObject({
        level: "error",
        event: "usage_metering_failed",
        extension: SLUG,
        table: TABLE,
        error_code: "K9O_UPSTREAM_UNAVAILABLE",
      });
      expect(line).not.toContain("SECRET-PROMPT-TEXT");
    } finally {
      errors.mockRestore();
    }
  });
});
