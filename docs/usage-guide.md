# OpenRouter Connector usage guide

For integrators and operators. Each task starts from a project and ends in a result you can check. Placeholders (`<gateway-url>`, `<project-slug>`, `<model-id>`) are listed in the [README](README.md#2-placeholders). The snippets read an operator token from `K9O_OPERATOR_TOKEN`.

Operators reach this extension only through the extension forwarder, signed in with a Console or CLI session. A personal access token is refused.

## Contents

1. [Connect your OpenRouter key and choose the models](#1-connect-your-openrouter-key-and-choose-the-models)
2. [Send the first request](#2-send-the-first-request)
3. [Follow one request end to end](#3-follow-one-request-end-to-end)
4. [Check which model answered](#4-check-which-model-answered)
5. [Rotate the OpenRouter key](#5-rotate-the-openrouter-key)
6. [Stop the connector and remove its data](#6-stop-the-connector-and-remove-its-data)

## 1. Connect your OpenRouter key and choose the models

**Goal:** Give the connector an OpenRouter key without the extension ever holding it, and name the models it may use.

**Before you start**

- An OpenRouter API key with access to the models you want.
- A project admin, and permission to install an extension in the project.

**Steps**

1. Install the OpenRouter Connector from the catalogue.
2. Enter your OpenRouter key for the role `openrouter-api` (shape `bearer`) that the connector requires. The key is write-only: the platform stores it, sends it as `Authorization: Bearer <key>` to `openrouter.ai` and never shows it again. The connector code never receives it.
3. In the install settings, set `models_allowlist` to the `vendor/model` ids you accept, and `default_model` to one of them if callers may omit the model. Nothing is preset: until both are set as needed, every call answers `409 OPENROUTER_CONNECTOR_NOT_CONFIGURED`.
4. Review the routing settings. `deny_prompt_collection` is on and the other two are off. They are requests sent to OpenRouter, not guarantees; the connector cannot verify what OpenRouter or the serving provider does with a prompt.

**Check**

- A request to `POST /infer` (task 2) answers 200. Without the key the platform refuses the call and the caller gets a `K9O_*` code with the platform's own message.

**When it goes wrong**

- `409 OPENROUTER_CONNECTOR_NOT_CONFIGURED`: `context.setting` names the setting to fill in.
- A `K9O_EXTENSION_PERMISSION_DENIED` answer: the role has no key or the grant is missing. Read `message` and `context`.
- `502 OPENROUTER_CONNECTOR_API_KEY_INVALID`: OpenRouter rejected the key. Enter a valid key.

**Next:** [Send the first request](#2-send-the-first-request).

## 2. Send the first request

**Goal:** Send one chat request and read the answer and the token counts.

**Before you start**

- Task 1 is done.
- An operator token with the PROJECT_EDITOR role in `K9O_OPERATOR_TOKEN`.

**Steps**

1. Call [`POST /infer`](api-reference.md#post-infer) with `Authorization: Bearer <operator-token>` and a JSON body. `messages` is required: a non-empty array of `{ role, content }`. `system` is optional and is placed first. `max_tokens` is optional (default 1024); when given it is an integer from 1 to 32768, and any other value is refused with 400.

   `snippets/illustrative/send-an-inference-request.ts`

   Illustrative: shows the shape of the call. Replace the placeholders for your project.

   ```ts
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
   ```

   Expected result: status 200 with `content`, `stop_reason`, `model_provenance` (`model`, `requested_model`, `provider`, `via`) and `usage` (`input_tokens`, `output_tokens`, and `cost` when OpenRouter reports one). The fields are in the [API reference](api-reference.md#post-infer).

**Check**

- `content` holds the text of the first choice, or `null` when the answer has no text.
- `usage` holds the token counts OpenRouter reported (0 when OpenRouter reported none).

**When it goes wrong**

- `400 OPENROUTER_CONNECTOR_INVALID_REQUEST`: `messages` must be a non-empty array of `{ role, content }` with `role` `system`, `user` or `assistant` and a string `content`. `context.field` names the failing field.
- `429 OPENROUTER_CONNECTOR_QUOTA_EXCEEDED`: OpenRouter rate limit, or the account has no credit left. The connector does not retry.
- `422 OPENROUTER_CONNECTOR_NO_COMPLIANT_PROVIDER`: no provider satisfies the routing requests for this model.
- `502 OPENROUTER_CONNECTOR_UPSTREAM_ERROR`: OpenRouter answered with an error status (`context.status`) or a body that was not JSON.

**Next:** [Follow one request end to end](#3-follow-one-request-end-to-end).

## 3. Follow one request end to end

**Goal:** Know what arrives, what is stored and what leaves for one request.

**Before you start:** Task 2 is done.

**Steps**

1. What arrives at the connector: the body of task 2 (`system`, `messages`, `max_tokens`). A `model` is optional.
2. What leaves for OpenRouter: one `POST https://openrouter.ai/api/v1/chat/completions` through the platform's authenticated send. The body holds `model` (your default model), `max_tokens` (50), `messages` (the `system` text first) and a `provider` object with the routing requests (`data_collection`, `allow_fallbacks`, and `zdr` when you turned it on). No other field from your request is forwarded.
3. Who sees the prompt: OpenRouter, and then the provider OpenRouter selects to serve the model. The connector does not inspect, log or store the prompt or the answer.
4. What is stored: one row in `openrouter_connector_usage` with `recorded_at`, `model`, `input_tokens`, `output_tokens` and `cost_credits`. No prompt and no answer is stored.
5. What returns: `content`, `stop_reason` (OpenRouter's `finish_reason`), `model_provenance` and `usage`.

**Check**

- The row count in `openrouter_connector_usage` grows by one for each answered request, and by none for a refused one.

**When it goes wrong**

- 200 but no row: the usage insert failed. The answer is unaffected and the function log holds a line with `event: usage_metering_failed`.

**Next:** [Check which model answered](#4-check-which-model-answered).

## 4. Check which model answered

**Goal:** Send a request that names a model and read which model and provider OpenRouter used.

**Before you start:** Task 2 is done.

**Steps**

1. Name the model. The id must be in the install's `models_allowlist`.

   `snippets/illustrative/request-a-model.ts`

   Illustrative: shows the shape of the call. Replace the placeholders for your project.

   ```ts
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
   ```

   With `<model-id>` set to an id in the allowlist, the answer is 200 and `model_provenance.model` is the id OpenRouter reports. With any other id, the answer is `403 OPENROUTER_CONNECTOR_MODEL_NOT_ALLOWED`. An automatic router such as `openrouter/auto` is refused even when it is listed.

**Check**

- `model_provenance.requested_model` is the id you sent. `model_provenance.model` is the id OpenRouter reports, often a dated snapshot of the same model. `model_provenance.provider` is OpenRouter's name for the provider that served the request, or `null` when the response gives none.

**When it goes wrong**

- `403 OPENROUTER_CONNECTOR_MODEL_NOT_ALLOWED`: the id is not in the allowlist, or it is an automatic router. Nothing was sent to OpenRouter. The allowlist is not a request field; the install settings decide it.

**Next:** [Rotate the OpenRouter key](#5-rotate-the-openrouter-key).

## 5. Rotate the OpenRouter key

**Goal:** Replace the OpenRouter key with a new one.

**Before you start**

- A new OpenRouter API key.
- A project admin who can enter the key for role `openrouter-api`.

**Steps**

1. Create the new key in your OpenRouter account.
2. Enter it again for role `openrouter-api`. The platform replaces the earlier key.
3. Send the request from task 2.
4. Delete the old key in your OpenRouter account.

**Check**

- The request from step 3 answers 200.

**When it goes wrong**

- `502 OPENROUTER_CONNECTOR_API_KEY_INVALID`: OpenRouter rejected the key that the role resolves to. Enter the new key again.

The extension stores nothing about the key, so there is nothing to change in the extension.

**Next:** [Stop the connector and remove its data](#6-stop-the-connector-and-remove-its-data).

## 6. Stop the connector and remove its data

**Goal:** Remove the connector and the usage rows it wrote.

**Before you start:** Permission to uninstall extensions in the project.

**Steps**

1. Uninstall the OpenRouter Connector. The platform calls the `purge` hook (`POST /hooks/purge`), which deletes every row in `openrouter_connector_usage`, and then drops the extension's schema.
2. Delete the key in your OpenRouter account if you no longer need it.

**Check**

- `openrouter_connector_usage` no longer exists after teardown.

**When it goes wrong**

- If the `purge` hook fails, the platform retries it. The hook is safe to repeat: deleting rows that are already gone changes nothing.
