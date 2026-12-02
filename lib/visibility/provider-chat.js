import { aicreditsChat } from "../ai/aicredits.js";

/**
 * Legacy visibility provider call. This is the route's only outbound AI path.
 * It uses the shared budget gate, so a direct fetch cannot skip the charge.
 */
export function visibilityProviderChat(model, messages, { web = false, signal } = {}) {
  return aicreditsChat(model, messages, {
    temperature: web ? 0.2 : 0.3,
    max_tokens: 700,
    signal,
  });
}
