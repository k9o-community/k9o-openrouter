/**
 * k9o-openrouter: package entry point (exports only).
 *
 * The function the platform runs is `src/background.ts` (the sandbox function `bff`). This file
 * builds no client and registers nothing, so importing it has no side effects.
 */

export {
  createChatCompletion,
  credentialsSender,
  refusingSender,
  OPENROUTER_CONNECTOR_ROLE,
  type AuthenticatedSender,
  type SenderRequest,
  type SenderResponse,
} from "./outbound.ts";
export { handleInfer, USAGE_TABLE, type HandlerDeps, type HandlerResponse } from "./handlers.ts";
