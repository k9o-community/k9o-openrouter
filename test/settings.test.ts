import { describe, expect, test } from "bun:test";
import { readOperatorSettings, type SettingsSource } from "../src/settings.ts";
import { OPENROUTER_CONNECTOR_ERROR_CODE } from "../src/errors.ts";

const src = (fetchFn: typeof fetch): SettingsSource => ({
  baseUrl: "https://gw.invalid",
  projectSlug: "proj",
  extensionSlug: "openrouter",
  pluginToken: "tok",
  fetchFn,
});
const reply = (values: unknown, status = 200) => (async () => Response.json({ data: { values } }, { status })) as unknown as typeof fetch;

describe("readOperatorSettings", () => {
  test("reads default_model (a list of at most one id, or a string) and the three routing settings", async () => {
    const a = await readOperatorSettings(src(reply({ models_allowlist: ["a/b"], default_model: [" a/b "], deny_prompt_collection: false, require_zero_retention: true, allow_provider_fallback: true })));
    expect(a).toEqual({ default_model: "a/b", models_allowlist: ["a/b"], deny_prompt_collection: false, require_zero_retention: true, allow_provider_fallback: true });
    expect((await readOperatorSettings(src(reply({ default_model: "c/d" })))).default_model).toBe("c/d");
    expect((await readOperatorSettings(src(reply({ default_model: [] })))).default_model).toBeUndefined();
  });

  test("routing settings absent take the declared defaults; a wrong-typed stored value takes the restrictive reading", async () => {
    const d = await readOperatorSettings(src(reply({})));
    expect([d.deny_prompt_collection, d.require_zero_retention, d.allow_provider_fallback]).toEqual([true, false, false]);
    const w = await readOperatorSettings(src(reply({ deny_prompt_collection: "no", require_zero_retention: "no", allow_provider_fallback: "yes" })));
    expect([w.deny_prompt_collection, w.require_zero_retention, w.allow_provider_fallback]).toEqual([true, true, false]);
  });

  test("reads the install's own config with the plugin token and invents no default model", async () => {
    let seen: { url: string; auth: string | null } | undefined;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen = { url, auth: new Headers(init.headers).get("authorization") };
      return Response.json({ data: { values: { models_allowlist: ["openai/gpt-4.1", "openai/o3-mini"] } } });
    }) as unknown as typeof fetch;
    const s = await readOperatorSettings(src(fetchFn));
    expect(seen).toEqual({ url: "https://gw.invalid/@proj/extensions/openrouter/config", auth: "Bearer tok" });
    expect(s.models_allowlist).toEqual(["openai/gpt-4.1", "openai/o3-mini"]);
    // no default_model setting stored: the connector invents none (the allowlist order is not a default)
    expect(s.default_model).toBeUndefined();
  });

  test("an unset allowlist passes through as unset (the handler refuses it) and a stored audit_inference_enabled value is not read", async () => {
    const s = await readOperatorSettings(src(reply({ audit_inference_enabled: true })));
    expect(s.models_allowlist).toBeUndefined();
    expect(s.default_model).toBeUndefined();
    expect(Object.keys(s).sort()).toEqual(["allow_provider_fallback", "deny_prompt_collection", "models_allowlist", "require_zero_retention"]);
  });

  test("a refusal, a bad body or a network error is SETTINGS_UNAVAILABLE, with nothing echoed", async () => {
    const cases: typeof fetch[] = [
      reply({}, 403),
      (async () => new Response("not json")) as unknown as typeof fetch,
      reply("nope"),
      (async () => Response.json({})) as unknown as typeof fetch,
      (async () => { throw new Error("ECONNRESET-SECRET"); }) as unknown as typeof fetch,
    ];
    for (const c of cases) {
      const err = await readOperatorSettings(src(c)).then(() => null, (e) => e as { code: string; message: string });
      expect(err?.code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.SETTINGS_UNAVAILABLE);
      expect(err?.message).not.toContain("SECRET");
    }
  });
});
