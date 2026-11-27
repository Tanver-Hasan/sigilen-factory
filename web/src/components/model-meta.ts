/**
 * Return the human-readable context window label for a configured factory model.
 */
export function getModelContextWindow(model?: string | null): string {
  const m = String(model || "").trim().toLowerCase();
  if (!m) return "200k ctx";
  if (m.includes("fable") || m.includes("opus") || m.includes("claude-4") || m.includes("claude-5")) {
    return "1M ctx";
  }
  if (m.includes("sonnet") || m.includes("haiku")) {
    return "200k ctx";
  }
  if (m.includes("gemini")) {
    return "1M ctx";
  }
  if (m.includes("grok-4.7") || m.includes("grok-4.6") || m.includes("grok-4.5") || m.includes("grok")) {
    return "256k ctx";
  }
  if (m.includes("composer")) {
    return "200k ctx";
  }
  if (m.includes("gpt-5") || m.includes("o3") || m.includes("o4")) {
    return "400k ctx";
  }
  return "200k ctx";
}

