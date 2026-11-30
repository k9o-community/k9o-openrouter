import { describe, expect, test } from "bun:test";
import {
  createChatCompletion,
  credentialsSender,
  refusingSender,
  OPENROUTER_CONNECTOR_ROLE,
  type AuthenticatedSender,
  type SenderRequest,
} from "../src/outbound.ts";
import { OPENROUTER_CONNECTOR_ERROR_CODE, OpenRouterConnectorExtensionError } from "../src/errors.ts";

function sender(status: number, body: string) {
  const calls: { role: string; request: SenderRequest }[] = [];
  const s: AuthenticatedSender = {
    async send(role, request) {
      calls.push({ role, request });
      return { status, headers: {}, body };
    },
  };
  return { s, calls };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as OpenRouterConnectorExtensionError).code;
  }
  return "no-throw";
}

describe("refusingSender (production default)", () => {
  test("refuses with the typed code and performs no I/O", async () => {
    expect(await codeOf(createChatCompletion({ model: "m" }))).toBe(
      OPENROUTER_CONNECTOR_ERROR_CODE.CREDENTIAL_BROKER_UNAVAILABLE,
    );
    expect(await codeOf(refusingSender.send("openrouter-api", { method: "POST", url: "/x" }))).toBe(
      OPENROUTER_CONNECTOR_ERROR_CODE.CREDENTIAL_BROKER_UNAVAILABLE,
    );
  });
});

describe("createChatCompletion", () => {
  test("sends a canonical request to the role: POST /v1/chat/completions, no credential header", async () => {
    const { s, calls } = sender(200, JSON.stringify({ choices: [] }));
    await createChatCompletion({ model: "openai/gpt-4o-mini", messages: [] }, s);
    expect(calls.length).toBe(1);
    expect(calls[0]!.role).toBe(OPENROUTER_CONNECTOR_ROLE);
    expect(calls[0]!.request.method).toBe("POST");
    expect(calls[0]!.request.url).toBe("/api/v1/chat/completions");
    const headerNames = Object.keys(calls[0]!.request.headers ?? {}).map((h) => h.toLowerCase());
    expect(headerNames).not.toContain("authorization");
    expect(headerNames).not.toContain("x-api-key");
    expect(calls[0]!.request.url.startsWith("/")).toBe(true);
  });

  test("maps 401, 429 and other statuses to typed errors without echoing upstream text", async () => {
    expect(await codeOf(createChatCompletion({}, sender(401, "{}").s))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.API_KEY_INVALID);
    expect(await codeOf(createChatCompletion({}, sender(429, "{}").s))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.QUOTA_EXCEEDED);
    const hostile = "‮​<script>";
    try {
      await createChatCompletion({}, sender(500, hostile).s);
      throw new Error("expected throw");
    } catch (e) {
      const err = e as OpenRouterConnectorExtensionError;
      expect(err.code).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_ERROR);
      expect(err.message).not.toContain(hostile);
      expect(err.context?.["status"]).toBe(500);
    }
  });

  test("a 2xx with a non-JSON or non-object body is an upstream error", async () => {
    expect(await codeOf(createChatCompletion({}, sender(200, "not json").s))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_ERROR);
    expect(await codeOf(createChatCompletion({}, sender(200, "[1]").s))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.UPSTREAM_ERROR);
  });
});

describe("credentialsSender (k9o.credentials.send)", () => {
  function fakeCredentials(result: { status: number; body: string } | Error) {
    const calls: { role: string; request: { method: string; url: string; headers?: Record<string, string>; body?: string } }[] = [];
    const client = {
      async send(role: string, request: { method: string; url: string; headers?: Record<string, string>; body?: string }) {
        calls.push({ role, request });
        if (result instanceof Error) throw result;
        return { status: result.status, headers: { "content-type": "application/json" }, body: new TextEncoder().encode(result.body) };
      },
    };
    return { client, calls };
  }

  test("sends the role, the bound origin plus the path, and decodes the body", async () => {
    const { client, calls } = fakeCredentials({ status: 200, body: '{"id":"c1","choices":[]}' });
    const out = await createChatCompletion({ model: "m", messages: [] }, credentialsSender(client));
    expect(out.id).toBe("c1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.role).toBe(OPENROUTER_CONNECTOR_ROLE);
    expect(calls[0]!.request.method).toBe("POST");
    expect(calls[0]!.request.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(calls[0]!.request.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(calls[0]!.request.body!)).toEqual({ model: "m", messages: [] });
  });

  test("a platform refusal reaches the caller unchanged, with no retry", async () => {
    const refusal = Object.assign(new Error("no grant"), { code: "K9O_EXTENSION_PERMISSION_DENIED" });
    const { client, calls } = fakeCredentials(refusal);
    await expect(createChatCompletion({}, credentialsSender(client))).rejects.toBe(refusal);
    expect(calls).toHaveLength(1);
  });

  test("a 401 from the vendor maps to API_KEY_INVALID through the sender", async () => {
    const { client } = fakeCredentials({ status: 401, body: "{}" });
    expect(await codeOf(createChatCompletion({}, credentialsSender(client)))).toBe(OPENROUTER_CONNECTOR_ERROR_CODE.API_KEY_INVALID);
  });
});
