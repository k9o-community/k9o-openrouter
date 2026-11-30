#!/bin/sh
# Send one chat request through the OpenRouter Connector and read the answer and the token counts.
# Needs an operator token with the PROJECT_EDITOR role in K9O_OPERATOR_TOKEN.
set -eu

curl -sS -X POST "<gateway-url>/@<project-slug>/extensions/openrouter/api/infer" \
  -H "Authorization: Bearer $K9O_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -w '\nHTTP %{http_code}\n' \
  -d '{
    "system": "Answer in one word.",
    "messages": [{ "role": "user", "content": "What is the capital of France?" }],
    "max_tokens": 50
  }'
