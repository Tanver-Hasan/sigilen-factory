/**
 * Devin CLI driver (`devin -p`).
 * Automatically joins the coding & failover pool once Devin CLI / DEVIN_API_KEY is configured.
 */
export function buildDevinInvocation({ prompt, model, readOnly = false, streamJson = false }) {
  const args = ["-p", "--output-format", streamJson ? "stream-json" : "text"];

  if (model && model !== "default") {
    args.push("--model", model);
  }

  if (!readOnly) {
    args.push("--yes");
  }

  return {
    command: process.env.DEVIN_CLI_BIN || "devin",
    args,
    stdin: prompt,
  };
}

