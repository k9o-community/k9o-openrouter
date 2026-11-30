import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { manifest } from "../manifest.ts";

const m = manifest as unknown as Record<string, any>;
const text = JSON.stringify(m).toLowerCase();

describe("openrouter manifest", () => {
  test("slug, category (singular), pricing and the tier-free listing", () => {
    expect(m["slug"]).toBe("openrouter");
    expect(m["attribution"].function_category).toBe("ai-tool");
    expect(m["pricing"]).toBeUndefined(); // a $0 flat rate is refused by the catalogue signer: free until priced
    expect(text).not.toContain("private perimeter");
  });

  test("description and tagline fit the registration limits", () => {
    expect((m["description"] as string).length).toBeLessThanOrEqual(280);
    expect((m["listing"].tagline as string).length).toBeLessThanOrEqual(64);
  });

  test("declares a bearer credential role and holds no credential, and names its issuer and destination host", () => {
    expect(m["requires"]).toEqual([
      { role: "openrouter-api", shape: "bearer", issuer: "openrouter", destination_hosts: ["openrouter.ai"] },
    ]);
    expect(m["permissions"].some((p: { domain: string }) => p.domain === "secrets")).toBe(false);
  });

  test("declares only the purge hook and no webhookIngress; the settings are install settings, not flags", () => {
    expect(m["hooks"]).toEqual({ purge: { url: "POST /hooks/purge" } });
    expect(m["webhookIngress"]).toBeUndefined();
    expect(m["feature_flags"]).toBeUndefined();
  });

  test("the allowlist and default model default empty (no built-in model); the three routing settings have the spec defaults", () => {
    const cfg = m["install_config"] as Record<string, any>[];
    expect(cfg.map((c) => c["key"])).toEqual(["models_allowlist", "default_model", "deny_prompt_collection", "require_zero_retention", "allow_provider_fallback"]);
    const byKey = Object.fromEntries(cfg.map((c) => [c["key"], c]));
    expect(byKey["default_model"].default).toEqual([]);
    expect(byKey["default_model"].max_items).toBe(1);
    expect(byKey["deny_prompt_collection"]).toMatchObject({ type: "boolean", default: true });
    expect(byKey["require_zero_retention"]).toMatchObject({ type: "boolean", default: false });
    expect(byKey["allow_provider_fallback"]).toMatchObject({ type: "boolean", default: false });
    const list = cfg[0]!;
    expect(list["type"]).toBe("list");
    expect(list["default"]).toEqual([]);
    expect(list["max_items"]).toBeLessThanOrEqual(100);
    expect(list["item_max_length"]).toBeLessThanOrEqual(255);
    const re = new RegExp(list["item_pattern"]);
    for (const ok of ["openai/gpt-4o-mini", "openai/gpt-4.1", "meta-llama/llama-3.3-70b-instruct:free"]) expect(re.test(ok)).toBe(true);
    for (const bad of ["", "GPT", "gpt 4", "-x", "a".repeat(129), "gpt-4o\r\nx", "gpt-4o-mini", "https://x/y"]) expect(re.test(bad)).toBe(false);
  });

  test("makes no sovereign, private, on-premise, stays-with-you, training or custody claim", () => {
    for (const banned of [
      "sovereign",
      "on-premise",
      "stays with you",
      "your data stays",
      "never used to train",
      "zero-knowledge",
      "encrypted under your own key",
    ]) {
      expect(text).not.toContain(banned);
    }
    expect(text).toContain("passes through openrouter and then through the provider that serves the model");
  });

  test("the listing says the vendor bills the tenant and the key is the tenant's own", () => {
    const d = (m["listing"].description as string).toLowerCase();
    expect(d).toContain("openrouter bills you directly");
    expect(d).toContain("your own openrouter api key");
    expect(d).not.toContain("third-party model provider");
  });

  test("never reintroduces an embeddings path", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "outbound.ts"), "utf8");
    expect(src).not.toContain("/embeddings");
  });
});

describe("authenticated_send grant", () => {
  test("declares the egress authenticated_send grant for exactly the openrouter-api role", async () => {
    const grants = (m["permissions"] as { domain: string; action: string; qualifier: unknown }[]).filter(
      (p) => p.domain === "egress" && p.action === "authenticated_send",
    );
    expect(grants).toHaveLength(1);
    expect(grants[0]!.qualifier).toEqual(["openrouter-api"]);
  });
});
