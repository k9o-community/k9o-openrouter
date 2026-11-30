#!/bin/sh
# Name a model in the request and read which model answered.
# Needs an operator token with the PROJECT_EDITOR role in K9O_OPERATOR_TOKEN.
set -eu

curl -sS -X POST "<gateway-url>/@<project-slug>/extensions/openrouter/api/infer" \
  -H "Authorization: Bearer $K9O_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -w '\nHTTP %{http_code}\n' \
  -d '{
    "model": "<model-id>",
    "messages": [{ "role": "user", "content": "What is the capital of France?" }]
  }'
