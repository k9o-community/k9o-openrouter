import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("module-load client placeholder is https, never plain http to a non-loopback host", () => {
  const src = readFileSync(new URL("../src/background.ts", import.meta.url), "utf8");
  const urls = [...src.matchAll(/baseUrl:\s*"([^"]+)"/g)].map((m) => m[1]!);
  expect(urls.length).toBeGreaterThan(0);
  for (const u of urls) {
    const { protocol, hostname } = new URL(u);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
    expect(protocol === "https:" || loopback).toBe(true);
  }
});
