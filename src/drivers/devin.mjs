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
    "--prompt-file",
    "/tmp/devin-prompt.txt",
  ];

  if (model && model !== "default") {
    args.push("--model", model);
  }

  const script = `cat >/tmp/devin-prompt.txt && exec ${[devinBin, ...args].map(shellQuote).join(" ")}`;
  return {
    command: "bash",
    args: ["-c", script],
    stdin: prompt,
  };
}

