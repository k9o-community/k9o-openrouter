// Name a model in the request and read which model answered.
// Needs an operator token with the PROJECT_EDITOR role in K9O_OPERATOR_TOKEN.

const gatewayUrl = "<gateway-url>";
const projectSlug = "<project-slug>";
const token = process.env["K9O_OPERATOR_TOKEN"];
if (!token) throw new Error("Set K9O_OPERATOR_TOKEN to an operator token");

const res = await fetch(`${gatewayUrl}/@${projectSlug}/extensions/openrouter/api/infer`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "<model-id>",
    messages: [{ role: "user", content: "What is the capital of France?" }],
  }),
});
const body = await res.json();

if (res.status === 200) {
  // requested_model is the id you sent; model is the id OpenRouter reports it used; provider is the name OpenRouter gives, or null.
  const p = body.model_provenance;
  console.log(p.requested_model, "->", p.model, "served by", p.provider);
} else {
  console.error(res.status, body.code, JSON.stringify(body.context));
  process.exitCode = 1;
}
