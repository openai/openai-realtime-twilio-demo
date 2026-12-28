// Keep the readiness check and number update in sync with the signed POST route.
export const voiceMethod = "POST";

export function webhookReady(expected: string, actual: string, method: string) {
  return !!expected && actual === expected && method === voiceMethod;
}
