/**
 * Devin CLI driver (`devin -p`).
 * Auth is the CLI session in the factory auth volume (`devin auth login`), not an API key.
 * Print mode does not read stdin and rejects `--output-format`, so the prompt is written
 * to a file inside the worker and passed with `--prompt-file`.
 */
function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export function buildDevinInvocation({ prompt, model, readOnly = false }) {
  const devinBin = process.env.DEVIN_CLI_BIN || "devin";
  const args = [
    "-p",
    "--process-model",
    "in-process",
    "--respect-workspace-trust",
    "false",
    "--permission-mode",
    readOnly ? "auto" : "dangerous",
  ];

  if (model && model !== "default") {
    args.push("--model", model);
  }

  // One prompt file per run: local-mode workers share /tmp, so a fixed path would let
  // concurrent workers overwrite (and run) each other's prompts.
  const script = `prompt_file="$(mktemp "\${TMPDIR:-/tmp}/devin-prompt.XXXXXX")" && cat >"$prompt_file" && exec ${[devinBin, ...args].map(shellQuote).join(" ")} --prompt-file "$prompt_file"`;
  return {
    command: "bash",
    args: ["-c", script],
    stdin: prompt,
  };
}

