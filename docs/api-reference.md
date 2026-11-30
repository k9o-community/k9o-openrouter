# OpenRouter Connector API reference

For operators and integrators. Every route, hook, table, setting and error the extension exposes.

## Contents

1. [Routes and webhooks](#1-routes-and-webhooks)
   - [`POST /infer`](#post-infer)
   - [`GET /usage`](#get-usage)
   - [Hook `purge`](#hook-purge)
2. [Tables](#2-tables)
3. [Settings](#3-settings)
4. [Errors](#4-errors)
5. [What the connector sends to OpenRouter](#5-what-the-connector-sends-to-openrouter)

Common to the routes:

- URL: `<gateway-url>/@<project-slug>/extensions/openrouter/api/<route>`.
- Authentication: `Authorization: Bearer <operator-token>`. The extension declares the `operator-jwt` scheme.
- Body: JSON.
- Errors: `{ "code": string, "message": string, "context"?: object }`. Messages are constant text; values from the request travel in `context`. No prompt or answer text appears in a message or a context.
- The function is one sandbox function named `bff`. It registers no webhook route.

## 1. Routes and webhooks

### `POST /infer`

Sends one chat request to OpenRouter's chat completions API with the operator's bound key and returns the normalized answer. The prompt passes through OpenRouter and then through the provider that serves the model.

| | |
|---|---|
| Called by | operator |
| Needs | PROJECT_EDITOR, in the project named in the URL; a credential bound to role `openrouter-api`; the install settings from [section 3](#3-settings) |
| Idempotent | no |
| Limits | none set by the extension; no retry on a failed OpenRouter call |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `messages` | array of object | yes | none | At least 1 entry. Each is `{ role, content }`. |
| `messages[].role` | string | yes | none | `system`, `user` or `assistant`. |
| `messages[].content` | string | yes | none | Forwarded unchanged. |
| `system` | string | no | none | When a non-empty string, sent as the first message with role `system`. |
| `model` | string | no | the install's `default_model` | A `vendor/model` id that must be in the allowlist. `openrouter/auto` and every other `openrouter/` id are refused, as is the `:online` variant. |
| `max_tokens` | integer | no | 1024 | An integer from 1 to 32768, sent to OpenRouter as `max_tokens`. Any other value (zero, negative, fractional, a string, `null`, above 32768) is refused with 400 `OPENROUTER_CONNECTOR_INVALID_REQUEST` and nothing is sent. Leave it out for the default. |

Other fields are ignored. The allowed models, the default model and the routing settings are not request fields; see [Settings](#3-settings).

**Output (200)**

| Field | Type | Notes |
|---|---|---|
| `content` | string or null | Text of the first choice's message; `null` when there is none. |
| `stop_reason` | string or null | OpenRouter's `finish_reason` for the first choice; `null` when there is none. |
| `model_provenance.model` | string | The model id OpenRouter reports as having served the request; the requested id when it reports none. |
| `model_provenance.requested_model` | string | The model the connector asked for. |
| `model_provenance.provider` | string or null | OpenRouter's name for the provider that served the request, when the response gives one; otherwise `null`. |
| `model_provenance.via` | string | Always `openrouter`. |
| `usage.input_tokens` | integer | OpenRouter's `prompt_tokens`; 0 when absent. |
| `usage.output_tokens` | integer | OpenRouter's `completion_tokens`; 0 when absent. |
| `usage.cost` | number | The cost OpenRouter reports for the request, in credits. Present only when OpenRouter reports one. |

**Errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `OPENROUTER_CONNECTOR_INVALID_REQUEST` | 400 | `messages` is missing, not an array or empty, a `role` is not allowed, or a `content` is not a string. | Fix the field in `context.field`. |
| `OPENROUTER_CONNECTOR_NOT_CONFIGURED` | 409 | `models_allowlist` is empty, or the call names no model and `default_model` is unset. | A project admin sets the setting named in `context.setting`. |
| `OPENROUTER_CONNECTOR_MODEL_NOT_ALLOWED` | 403 | The model is not in the allowlist, or it is an automatic router. | Name an allowed model. |
| `OPENROUTER_CONNECTOR_NO_COMPLIANT_PROVIDER` | 422 | OpenRouter reports no provider that satisfies the routing requests. | Choose another model, or an admin changes the routing settings. The call is never retried with looser settings. |
| `OPENROUTER_CONNECTOR_SETTINGS_UNAVAILABLE` | 503 | The install settings could not be read, so nothing was routed. | Send again. |
| `OPENROUTER_CONNECTOR_UPSTREAM_TIMEOUT` | 504 | The call to OpenRouter timed out. | Send again. |
| `OPENROUTER_CONNECTOR_API_KEY_INVALID` | 502 | OpenRouter answered 401. | Replace the key for role `openrouter-api`. |
| `OPENROUTER_CONNECTOR_QUOTA_EXCEEDED` | 429 | OpenRouter answered 429 or 402. | Wait, or add credit to the OpenRouter account. |
| `OPENROUTER_CONNECTOR_UPSTREAM_ERROR` | 502 | OpenRouter answered another non-2xx status, or a body that is not a JSON object. | Send again. |
| `K9O_*` | 400, 403, 429 or 502 | The platform refused the send. | See the error table. |

**Example**: `snippets/illustrative/send-an-inference-request.ts`, `snippets/illustrative/send-an-inference-request.sh`, `snippets/illustrative/request-a-model.ts`, `snippets/illustrative/request-a-model.sh`

### `GET /usage`

Reports the usage the connector stored: the number of routed requests, the input and output token counts and the cost OpenRouter reported, in total and per model.

| | |
|---|---|
| Called by | operator |
| Needs | PROJECT_ADMIN, in the project named in the URL; the `tables` read grant on its own schema |
| Idempotent | yes (read-only) |
| Limits | reads at most 20,000 stored rows per call |

**Input (query)**

| Field | Type | Required | Notes |
|---|---|---|---|
| `since` | string | no | ISO 8601 time with an offset. Counts rows recorded at or after it. |
| `until` | string | no | ISO 8601 time with an offset. Counts rows recorded before it. |

**Output (200)**

| Field | Type | Notes |
|---|---|---|
| `window` | object | `since` and `until` as applied (UTC), each `null` when not given. |
| `totals` | object | `requests`, `input_tokens`, `output_tokens` and `cost` over the stored rows. |
| `by_model` | array | The same four counts per `model`, sorted by model id. |
| `complete` | boolean | `false` when the read stopped at its row limit before the last stored row; the figures are then a lower bound. |

The figures are sums of stored rows and nothing else. `cost` is the sum of the costs OpenRouter reported; a row with no reported cost adds 0. A request whose usage write failed left no row and is not counted. Errors: `OPENROUTER_CONNECTOR_INVALID_REQUEST` (400, `context.field` is `since` or `until`), and the platform's `K9O_*` refusals.

### Hook `purge`

Deletes every row in `openrouter_connector_usage`. Declared as `POST /hooks/purge`.

| | |
|---|---|
| Called by | the platform, at teardown of the extension; not an operator or end-user call |
| Needs | the extension's `tables` write grant on its own schema |
| Idempotent | yes (deleting rows that are gone changes nothing) |
| Limits | one delete of all rows per delivery |

**Input:** none.

**Output**

| Field | Type | Notes |
|---|---|---|
| `ok` | boolean | `true`. |

**Errors:** a failure to delete propagates as a server error and the platform retries the hook.

## 2. Tables

### `openrouter_connector_usage`

Schema `k9o_<proj_id>_ext_openrouter_connector`. One row per answered request. No prompt, no answer and no personal data is stored.

| Column | Type | Nullable | Default | Notes |
|---|---|---|---|---|
| `id` | bigint | no | generated | Primary key. |
| `recorded_at` | timestamp with time zone | no | `now()` | The extension writes the time of the request. |
| `model` | text | no | none | The model id OpenRouter reports as having served the request; the requested id when it reports none. |
| `input_tokens` | bigint | no | 0 | |
| `output_tokens` | bigint | no | 0 | |
| `cost_credits` | numeric(20,10) | yes | none | The cost OpenRouter reports, in credits; null when it reports none. |

Indexes: primary key on `id`; `idx_openrouter_usage_recorded` on `recorded_at` descending; `idx_openrouter_usage_model` on `model`.

Access: the function inserts rows, `GET /usage` reads the model, token and cost columns, and the `purge` hook deletes them. Retention: rows stay until `purge`; the connector claims no retention period. A failed insert does not fail the request; the function writes one error line to its log.

## 3. Settings

Install settings, set by a project admin and read by the function on every request with its own plugin token. A request body never supplies one: a body field with the same name is ignored.

| Setting | Type | Default | Range | Takes effect |
|---|---|---|---|---|
| `models_allowlist` | list of string | empty | at most 100 entries; each `vendor/model` of 128 characters or fewer: lowercase letters, digits and `.`, `_`, `-` in the vendor part, one `/`, then letters, digits and `.`, `_`, `:`, `-` | Per request |
| `default_model` | list of at most one string | empty | one id in the same form; must also be in `models_allowlist` | Per request |
| `deny_prompt_collection` | boolean | on | | Per request |
| `require_zero_retention` | boolean | off | | Per request |
| `allow_provider_fallback` | boolean | off | | Per request |

There is no built-in model and no built-in allowlist. While `models_allowlist` is empty, or the call names no model and `default_model` is empty, `POST /infer` answers `409 OPENROUTER_CONNECTOR_NOT_CONFIGURED` and sends nothing. `default_model` is a list of at most one id because a setting declared as a plain string cannot hold a `vendor/model` id.

The three routing settings are requests sent to OpenRouter (see [section 5](#5-what-the-connector-sends-to-openrouter)). They are not guarantees about what OpenRouter or the serving provider retains or does with a prompt; the connector cannot verify that. A stored value of the wrong type is read as the restrictive choice. If the settings cannot be read, the route answers `503 OPENROUTER_CONNECTOR_SETTINGS_UNAVAILABLE`. The connector does not write audit events; the platform records settings changes and enable events itself.

## 4. Errors

A retry can succeed for `OPENROUTER_CONNECTOR_QUOTA_EXCEEDED`, `OPENROUTER_CONNECTOR_UPSTREAM_ERROR`, `OPENROUTER_CONNECTOR_UPSTREAM_TIMEOUT`, `OPENROUTER_CONNECTOR_SETTINGS_UNAVAILABLE` and the platform's 429 and 502 codes after a wait. The others need a change first.

| Code | Status | Reasons (`context`) and meaning |
|---|---|---|
| `OPENROUTER_CONNECTOR_INVALID_REQUEST` | 400 | `context.field` is `messages`, `messages[].role` or `messages[].content`; `context.index` is the position of the failing message. |
| `OPENROUTER_CONNECTOR_INVALID_ALLOWLIST` | 400 | The configured allowlist has an entry that is not a valid `vendor/model` id. `context.field` is `models_allowlist`; `context.index` names the entry. |
| `OPENROUTER_CONNECTOR_MODEL_NOT_ALLOWED` | 403 | `context.model` is the requested id. The id is not in the allowlist, or it is an automatic router. |
| `OPENROUTER_CONNECTOR_NOT_CONFIGURED` | 409 | `context.setting` is `models_allowlist` or `default_model`. The message names the setting, never a value. |
| `OPENROUTER_CONNECTOR_NO_COMPLIANT_PROVIDER` | 422 | OpenRouter reports no provider that satisfies the routing requests for the model. `context.status` is OpenRouter's status. |
| `OPENROUTER_CONNECTOR_QUOTA_EXCEEDED` | 429 | OpenRouter answered 429 (rate limit) or 402 (credit used up). `context.status` says which. |
| `OPENROUTER_CONNECTOR_API_KEY_INVALID` | 502 | OpenRouter answered 401: it rejected the key. No `context`. |
| `OPENROUTER_CONNECTOR_UPSTREAM_ERROR` | 502 | `context.status` is OpenRouter's status. Messages: `OpenRouter returned an error response.`, `OpenRouter returned a non-JSON response.`, `OpenRouter returned no completion object.` |
| `OPENROUTER_CONNECTOR_SETTINGS_UNAVAILABLE` | 503 | The install settings could not be read. Nothing was routed. No `context`. |
| `OPENROUTER_CONNECTOR_UPSTREAM_TIMEOUT` | 504 | OpenRouter answered 408 or 504, or the platform or network timed out. Constant message, no `context`, nothing from the upstream or the platform. |
| `OPENROUTER_CONNECTOR_CREDENTIAL_BROKER_UNAVAILABLE` | 503 | The handler was given no sender and made no request. The function always gives it one, so a caller does not meet this code. |

Platform refusals pass through with the platform's own `code`, `message` and `context`. The status is chosen by the code:

| Code | Status |
|---|---|
| `K9O_INVALID_FIELD_VALUE` | 400 |
| `K9O_EXTENSION_PERMISSION_DENIED` | 403 |
| `K9O_ACCESS_DENIED` | 403 |
| `K9O_RATE_LIMITED` | 429 |
| `K9O_UPSTREAM_UNAVAILABLE` | 502 |
| any other `K9O_*` code | 502 |

Anything else the function throws is a server error (500), never a success.

## 5. What the connector sends to OpenRouter

One `POST /api/v1/chat/completions` per call, to `openrouter.ai`, through the platform's authenticated send. The body is:

| Field | Value |
|---|---|
| `model` | The resolved model id. |
| `messages` | The `system` text first (when given), then the request's messages, unchanged. |
| `max_tokens` | The request's `max_tokens`, or 1024. |
| `provider.data_collection` | `"deny"` when `deny_prompt_collection` is on, otherwise `"allow"`. |
| `provider.zdr` | `true`, sent only when `require_zero_retention` is on. |
| `provider.allow_fallbacks` | `true` when `allow_provider_fallback` is on, otherwise `false`. |

The connector sends no `models` list, no `route`, no `plugins` and no provider `order`, `only` or `ignore`, so the chosen model is the only model and OpenRouter's own routing options are not used. These parameters are described in OpenRouter's published provider-routing documentation at `https://openrouter.ai/docs/features/provider-routing`. Each is an instruction to OpenRouter.

OpenRouter reports a failure to find a qualifying provider as a 503 (or, when a data policy rules out every endpoint, a 404) with a message about routing requirements. The connector reads that message only to choose the error code and never copies it.
