import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { manifest } from "../manifest.ts";
import { OPENROUTER_ORIGIN, CHAT_COMPLETIONS_PATH } from "../src/outbound.ts";

describe("the one vendor host", () => {
  test("the origin the sender uses is the host the manifest declares, and no real host is written as a literal anywhere in src (the boot placeholder is a reserved .invalid name)", () => {
    const declared = manifest.requires![0]!.destination_hosts!;
    expect(declared).toEqual([new URL(OPENROUTER_ORIGIN).hostname]);
    expect(OPENROUTER_ORIGIN).toBe(`https://${declared[0]}`);
    expect(CHAT_COMPLETIONS_PATH.startsWith("/")).toBe(true);
    const SRC = join(import.meta.dir, "..", "src");
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : n.endsWith(".ts") ? [join(d, n)] : []));
    const hits = walk(SRC).filter((f) => /https?:\/\/[a-z0-9.-]+\.(?!invalid\b)[a-z]{2,}/i.test(readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "")));
    expect(hits.map((f) => f.slice(SRC.length))).toEqual([]);
  });
});
