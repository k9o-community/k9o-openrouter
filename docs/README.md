# OpenRouter Connector

The OpenRouter Connector sends a chat request to OpenRouter's chat completions API with the operator's own OpenRouter API key and returns the answer in one normalized shape. It connects to OpenRouter at `openrouter.ai`. The extension holds no key: the platform attaches the key to each request.

**A prompt sent through this connector passes through OpenRouter and then through the provider that OpenRouter selects to serve the model.** The platform does not choose that provider. The connector sends OpenRouter requests about that choice (see [section 4](#4-install-and-configure)); they are requests, and the connector cannot verify what OpenRouter or a provider does with a prompt.

For evaluators and integrators. The [usage guide](usage-guide.md) walks through the tasks and the [API reference](api-reference.md) lists the routes, the hook, the table, the settings and every error.

## Example

After the key is entered and the allowed models are set (see [section 4](#4-install-and-configure)), ask a model a question. The placeholders are explained in [section 2](#2-placeholders).

```sh
curl -sS -X POST "<gateway-url>/@<project-slug>/extensions/openrouter/api/infer" \
  -H "Authorization: Bearer $K9O_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "<model-id>",
    "messages": [{ "role": "user", "content": "What is the capital of France?" }]
  }'
```

The answer has `content`, `stop_reason`, `model_provenance` and `usage`. The [usage guide](usage-guide.md) walks through every task, the [snippets](snippets/illustrative/) hold more runnable examples in shell and TypeScript, and the [API reference](api-reference.md) lists the routes, the hook, the table, the settings and every error.

## Contents

1. [What it does and does not do](#1-what-it-does-and-does-not-do)
2. [Placeholders](#2-placeholders)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Before your first call](#5-before-your-first-call)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Troubleshooting](#8-troubleshooting)
9. [Where to go next](#9-where-to-go-next)

## 1. What it does and does not do

**It does**

- Serve `POST /infer`. The caller sends `messages`, and optionally `system`, `model` and `max_tokens`; the connector checks them, calls OpenRouter and answers with `content`, `stop_reason`, `model_provenance` and `usage`.
- Refuse every call until the operator sets the allowed models. No model and no allowlist are built in.
- Refuse any model that is not in the allowlist before anything is sent to OpenRouter.
- Refuse OpenRouter's automatic routers (`openrouter/auto` and every other id in the `openrouter/` namespace), even when listed, because a router hides which model and provider processed the prompt. It also refuses the `:online` variant of a model, which adds a web search step.
- Add three routing requests to every call from the install settings: ask OpenRouter to use only providers that do not collect prompts, optionally ask for zero-data-retention providers only, and ask it not to move a failed call to another provider.
- Record one row per answered request in `openrouter_connector_usage`: time, model, input tokens, output tokens and the cost OpenRouter reports.
- Pass a refusal from the platform (no credential bound, grant missing, rate limit) to the caller with the platform's own `K9O_*` code.
- Delete its usage rows when the platform calls the `purge` hook.
- Be the route for AI calls of extensions that declare `byo_llm_library_enabled`.

**It does not**

- Take any setting from the request body. The allowed models, the default model and the routing settings come from the install settings on every request.
- Hold, show or log the OpenRouter API key.
- Inspect, classify, log or store a prompt or an answer. They are in transit only.
- Stream. Each answer is one complete response.
- Serve embeddings.
- Forward options other than the model, the messages and `max_tokens`. It returns the text of the first choice only.
- Retry a failed OpenRouter call, and never with looser routing settings.
- Provide a Console page, a schedule or a webhook route.
- Make any claim about retention, residency or training by OpenRouter or the serving provider.

## 2. Placeholders

| Placeholder | Meaning |
|---|---|
| `<gateway-url>` | The base URL of the project's gateway. |
| `<project-slug>` | The project's slug. |
| `<operator-token>` | An operator's token (a JWT). Read from `K9O_OPERATOR_TOKEN` in the snippets. It is the access token from a Console sign-in or from CLI device login. A personal access token is refused. |
| `<model-id>` | An OpenRouter model id in the allowlist, in `vendor/model` form. |

## 3. Requirements

| Need | Detail |
|---|---|
| Caller | An operator token with the PROJECT_EDITOR role. `POST /infer` spends the bound key. `GET /usage` is read-only and needs PROJECT_ADMIN. |
| OpenRouter account | An OpenRouter API key with access to the models you allow. |
| Credential role | `openrouter-api`, shape `bearer`, entered directly by a project admin. The platform sends `Authorization: Bearer <key>`. The key is entered once, never shown again, held by the platform's credential custody. |
| Network | The platform sends to `openrouter.ai` on behalf of the extension. Allow that host if your deployment restricts outbound traffic. |
| Grants | `tables` schema, write and read on its own schema; `egress` authenticated send on role `openrouter-api`. |

## 4. Install and configure

Install the OpenRouter Connector in the project from the catalogue and enter the key for role `openrouter-api`. Then a project admin sets the install settings. Until both the allowed models and (for calls that name no model) the default model are set, the connector refuses with `OPENROUTER_CONNECTOR_NOT_CONFIGURED`.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| `models_allowlist` | list of string | empty | at most 100 ids; each `vendor/model`, up to 128 characters | The models the connector accepts. |
| `default_model` | list of at most one string | empty | one id, which must also be in `models_allowlist` | The model used when a request names none. |
| `deny_prompt_collection` | boolean | on | | Each request asks OpenRouter to route only to providers that do not collect or train on prompts. |
| `require_zero_retention` | boolean | off | | Each request asks OpenRouter to route only to zero-data-retention providers. The call fails with `OPENROUTER_CONNECTOR_NO_COMPLIANT_PROVIDER` when none serves the model. |
| `allow_provider_fallback` | boolean | off | | When off, each request asks OpenRouter not to move the request to another provider if the chosen one fails; the failure is returned. |

The three routing settings are requests sent to OpenRouter in the request's `provider` object (`data_collection`, `zdr`, `allow_fallbacks`). They are not retention guarantees: the platform cannot verify what OpenRouter or the serving provider does. The function reads all settings on every request with its own plugin token, never from the request body. If the settings cannot be read it answers `503 OPENROUTER_CONNECTOR_SETTINGS_UNAVAILABLE`.

To see your usage, a project admin calls `GET /usage`: request counts, token counts and the cost OpenRouter reported, from the stored rows, in total and per model, optionally between `since` and `until`.

## 5. Before your first call

Have these in place before you call the route:

- The OpenRouter Connector is installed and enabled in the project ([section 4](#4-install-and-configure)).
- Your OpenRouter API key is entered for role `openrouter-api`. Without it the platform refuses the send.
- `models_allowlist` has at least one entry, and `default_model` is set if callers name no model.
- You hold an operator token with the PROJECT_EDITOR role.
- You have filled the placeholders from [section 2](#2-placeholders).

The connector makes no proposals and has no approval step. It writes one table row per answered request into `openrouter_connector_usage`, which the platform creates when it installs the extension. No collection needs to exist beforehand.

The first route to call is [`POST /infer`](api-reference.md#post-infer). Its required field is `messages`, an array of at least one `{ role, content }` object, where `role` is `system`, `user` or `assistant` and `content` is a string. `system`, `model` and `max_tokens` are optional. The [usage guide](usage-guide.md#2-send-the-first-request) walks through the steps.

## 6. What it stores and where it sends data

| Where | What |
|---|---|
| Table `openrouter_connector_usage` (schema `k9o_<proj_id>_ext_openrouter_connector`) | One row per answered request: `recorded_at`, `model`, `input_tokens`, `output_tokens`, `cost_credits`. No prompt, no answer, no personal data. |
| Function log | When a usage row cannot be written, one JSON line on standard error with `event: usage_metering_failed`, the model and the error name and code. It holds no request content. The request still answers 200. |

Prompts and answers are in transit only. They can hold any class of personal data, because the calling extension decides what it sends and the connector does not classify it. The personal-data class of what is sent belongs to the calling extension's own declaration. The connector does not inspect, log or store them, and puts none in an error message.

The usage rows stay until the `purge` hook deletes them. `GET /usage` sums them for a project admin.

What leaves the platform: one HTTPS request per call to `https://openrouter.ai/api/v1/chat/completions`, sent through the platform's authenticated send. It carries the model, `max_tokens`, the messages (the `system` text first, when given) and the `provider` routing requests. The recipients of a prompt are OpenRouter and the provider it selects to serve the model, under the OpenRouter account the key belongs to. The extension sends to no other host.

## 7. Limits

| Limit | Value |
|---|---|
| `max_tokens` default | 1024 |
| `max_tokens` maximum | 32768 (an integer from 1 to 32768; any other value is refused with `OPENROUTER_CONNECTOR_INVALID_REQUEST`, HTTP 400, and nothing is sent) |
| Models per request | 1 (no model fallback list is sent) |
| Choices returned | the first |
| Retries on a failed OpenRouter call | 0 |
| Audit events | none written by the connector; the platform records settings changes and enable events itself |
| Request body size, rate, timeout | none set by the extension; the platform and OpenRouter apply theirs |

## 8. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| `409 OPENROUTER_CONNECTOR_NOT_CONFIGURED` | `models_allowlist` is empty, or the call names no model and `default_model` is unset. `context.setting` names the setting. | A project admin sets it in the install settings. |
| `403 OPENROUTER_CONNECTOR_MODEL_NOT_ALLOWED` | The model is not in the allowlist, or it is an automatic router. | Name an allowed model. |
| `422 OPENROUTER_CONNECTOR_NO_COMPLIANT_PROVIDER` | OpenRouter reports no provider that satisfies the routing requests (for example zero retention is requested and none serves the model). The call was not retried. | Choose another model, or an admin changes the routing settings. |
| `400 OPENROUTER_CONNECTOR_INVALID_REQUEST` | `messages` is missing or empty, a `role` is not `system`, `user` or `assistant`, or a `content` is not a string. `context.field` and `context.index` say which. | Fix the message. |
| `502 OPENROUTER_CONNECTOR_API_KEY_INVALID` | OpenRouter answered 401: it rejected the key. | Enter a valid key for `openrouter-api`. |
| `429 OPENROUTER_CONNECTOR_QUOTA_EXCEEDED` | OpenRouter answered 429 (rate limit) or 402 (credit used up). | Wait, or add credit to the OpenRouter account. |
| `502 OPENROUTER_CONNECTOR_UPSTREAM_ERROR` | OpenRouter answered another non-2xx status, or a body that was not a JSON object. `context.status` is the status. | Send again; if it persists, check OpenRouter's status. |
| A `K9O_*` code such as `K9O_EXTENSION_PERMISSION_DENIED` | The platform refused the send: for example no credential is bound to `openrouter-api`. | Read `message` and `context`; enter the key or fix the grant. |
| 200 but no row in `openrouter_connector_usage` | The usage insert failed. | Read the function log for `usage_metering_failed`. |

Every code, status and reason is in the [API reference](api-reference.md#4-errors).

## 9. Where to go next

- [Usage guide](usage-guide.md): enter the key, set the models, send a request, follow a request end to end, check which model answered, rotate the key, remove the data.
- [API reference](api-reference.md): the routes, the hook, the table, the settings and every error.
