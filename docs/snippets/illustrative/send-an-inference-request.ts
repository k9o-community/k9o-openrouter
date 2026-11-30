// Send one chat request through the OpenRouter Connector and read the answer and the token counts.
// Needs an operator token with the PROJECT_EDITOR role in K9O_OPERATOR_TOKEN.

const gatewayUrl = "<gateway-url>";
const projectSlug = "<project-slug>";
const token = process.env["K9O_OPERATOR_TOKEN"];
if (!token) throw new Error("Set K9O_OPERATOR_TOKEN to an operator token");

const res = await fetch(`${gatewayUrl}/@${projectSlug}/extensions/openrouter/api/infer`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    system: "Answer in one word.",
    messages: [{ role: "user", content: "What is the capital of France?" }],
    max_tokens: 50,
  }),
});
const body = await res.json();

if (res.status === 200) {
  console.log(res.status, JSON.stringify(body, null, 2));
} else if (body.code === "OPENROUTER_CONNECTOR_NOT_CONFIGURED") {
  // context.setting names the install setting a project admin still has to fill in.
  console.error(res.status, body.code, body.context.setting);
  process.exitCode = 1;
} else if (body.code === "OPENROUTER_CONNECTOR_QUOTA_EXCEEDED" || body.code === "K9O_RATE_LIMITED") {
  // OpenRouter or the platform asked you to slow down. The connector does not retry; wait, then send again.
  console.error(res.status, body.code);
  process.exitCode = 1;
} else {
  // Other connector codes and the platform's K9O_* codes: see the error table in api-reference.md.
  console.error(res.status, body.code, body.message);
  process.exitCode = 1;
}
