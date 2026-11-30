/**
 * Google Gemini CLI driver (`gemini -p`), signed in with a Google account in the factory auth volume, not an API key.
 * The full prompt goes through stdin (no argument-size limits); `-p` only tells it to work non-interactively. Write
 * runs auto-approve tools (`--yolo`) inside the worker container; read-only runs do not (tools that need approval are
 * refused, and the repo is mounted read-only).
 */
export function buildGeminiInvocation({ prompt, model, readOnly = false }) {
  const args = ["--output-format", "text"];
  if (!readOnly) args.push("--yolo");
  if (model && model !== "default") args.push("--model", model);
  args.push("-p", "Follow the instructions given on standard input.");
  return { command: process.env.GEMINI_CLI_BIN || "gemini", args, stdin: prompt };
}
