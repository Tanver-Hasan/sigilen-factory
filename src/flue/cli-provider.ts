import fs from "node:fs";
import path from "node:path";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  createProvider,
  type Message,
  type Model,
  type ProviderStreams,
  type Tool,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { loadConfig } from "../config.mjs";
import { invokeAgent } from "../drivers/index.mjs";
import { runCmd } from "../exec.mjs";
import { extractFinalJson } from "../gates.mjs";
import { openStateStore } from "../state.mjs";

/**
 * Flue model provider backed by the factory's agent CLIs (claude, cursor-agent, antigravity,
 * devin) and their existing OAuth logins: no API key anywhere. Each model call becomes one
 * headless CLI run through invokeAgent, so it inherits the factory's driver failover, rate-limit
 * cooldowns, health tracking and execution mode (local / docker / sbx).
 *
 * The CLIs return text, so tool use is a small JSON protocol: the model answers with either
 * {"tool_calls":[{"name":"...","arguments":{...}}]} or {"reply":"..."}; Flue runs the tools.
 *
 * Model ids: `factory-cli/auto` (the configured failover chain) or `factory-cli/<driver>` (that CLI
 * first, the rest of the chain as failover).
 */

export const CLI_PROVIDER_ID = "factory-cli";
const CLI_API = "factory-cli";
const DRIVER_MODELS = ["auto", "claude", "cursor", "antigravity", "devin"] as const;

/** Runs one prompt through a CLI and returns its final text, or throws with a reason. */
export type CliRunner = (input: { prompt: string; driver: string | null; signal?: AbortSignal }) => Promise<{ text: string; driver?: string }>;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

/** Replay system messages (prompt sections plus tool additions/removals) and render the transcript. */
export function transcriptToPrompt(messages: Message[], fallbackTools: Tool[] = []): { prompt: string; toolNames: Set<string> } {
  const system: string[] = [];
  const tools = new Map<string, Tool>(fallbackTools.map((tool) => [tool.name, tool]));
  const turns: string[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const section = textOf(message.content);
      if (section) system.push(section);
      for (const tool of (message as { toolsAdded?: Tool[] }).toolsAdded ?? []) tools.set(tool.name, tool);
      for (const ref of (message as { toolsRemoved?: { name: string }[] }).toolsRemoved ?? []) tools.delete(ref.name);
    } else if (message.role === "user") {
      turns.push(`USER:\n${textOf(message.content)}`);
    } else if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text" && part.text) turns.push(`ASSISTANT:\n${part.text}`);
        if (part.type === "toolCall") turns.push(`ASSISTANT CALLED TOOL ${part.name} (id ${part.id}) WITH ${JSON.stringify(part.arguments)}`);
      }
    } else if (message.role === "toolResult") {
      const result = message as { toolName: string; toolCallId: string; content: unknown; isError?: boolean };
      turns.push(`TOOL RESULT ${result.toolName} (id ${result.toolCallId})${result.isError ? " [ERROR]" : ""}:\n${textOf(result.content).slice(0, 20_000)}`);
    }
  }
  const catalog = [...tools.values()]
    .map((tool) => `- ${tool.name}: ${tool.description}\n  arguments JSON schema: ${JSON.stringify(tool.parameters).slice(0, 4000)}`)
    .join("\n");
  const prompt = [
    "You are the reasoning model behind an orchestration agent. Do not edit files or run commands yourself;",
    "decide the next step and answer with exactly ONE JSON object and nothing else:",
    '  {"tool_calls":[{"name":"<tool name>","arguments":{...}}]}  to call one or more tools, or',
    '  {"reply":"<final answer for the user>"}  when no tool is needed.',
    "",
    "## Instructions",
    system.join("\n\n") || "(none)",
    "",
    "## Available tools",
    catalog || "(none: always reply)",
    "",
    "## Conversation so far",
    turns.join("\n\n") || "(empty)",
  ].join("\n");
  return { prompt, toolNames: new Set(tools.keys()) };
}

/** Parse the CLI's answer into tool calls or a reply. Unparseable output is treated as a reply. */
export function parseCliDecision(text: string, toolNames: Set<string>): { toolCalls: { name: string; arguments: Record<string, unknown> }[]; reply: string } {
  const json = extractFinalJson(text) as { tool_calls?: unknown; reply?: unknown } | null;
  const calls = Array.isArray(json?.tool_calls)
    ? (json.tool_calls as { name?: unknown; arguments?: unknown }[])
        .filter((call) => typeof call?.name === "string" && toolNames.has(call.name))
        .map((call) => ({
          name: String(call.name),
          arguments: call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments) ? (call.arguments as Record<string, unknown>) : {},
        }))
    : [];
  if (calls.length > 0) return { toolCalls: calls, reply: "" };
  return { toolCalls: [], reply: typeof json?.reply === "string" ? json.reply : String(text || "").trim() };
}

/** Default runner: a read-only headless CLI run in a scratch workspace via the factory drivers. */
const defaultRunner: CliRunner = async ({ prompt, driver, signal }) => {
  const config = loadConfig();
  const state = openStateStore(config.runtime.stateFile);
  // Under worktreesDir so docker/sbx workers can mount it like any other worktree.
  const workspace = path.join(config.runtime.worktreesDir, "_flue-director");
  fs.mkdirSync(workspace, { recursive: true });
  // A real (empty) repo: Docker mode mounts <workspace>/.git, and CLIs expect to start inside a repo.
  if (!fs.existsSync(path.join(workspace, ".git"))) await runCmd("git", ["init", "-q"], { cwd: workspace, timeoutMs: 30_000 });
  const runConfig = driver
    ? { ...config, runtime: { ...config.runtime, implementerDriver: driver, implementerFailover: config.runtime.implementerFailover } }
    : config;
  const res = await invokeAgent({
    config: runConfig,
    state,
    logger: null,
    role: "planner",
    tier: "fast",
    prompt,
    worktreePath: workspace,
    baseRepoPath: workspace,
    readOnly: true,
    signal: signal ?? null,
  });
  if (!res?.ok) {
    throw new Error(res?.rateLimited ? "all CLI drivers are rate limited" : `CLI run failed: ${String(res?.stderr || res?.stdout || "").slice(-500)}`);
  }
  return { text: String(res.stdout || ""), driver: res.driver };
};

function blankMessage(model: Model<string>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  } as AssistantMessage;
}

function streamWith(run: CliRunner): ProviderStreams["stream"] {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      const message = blankMessage(model);
      stream.push({ type: "start", partial: message });
      try {
        const { prompt, toolNames } = transcriptToPrompt(context.messages, (context as { tools?: Tool[] }).tools ?? []);
        const { text, driver } = await run({ prompt, driver: model.id === "auto" ? null : model.id, signal: options?.signal });
        if (driver) message.responseModel = driver;
        const decision = parseCliDecision(text, toolNames);
        if (decision.toolCalls.length > 0) {
          decision.toolCalls.forEach((call, idx) => {
            const toolCall: ToolCall = { type: "toolCall", id: `cli_${Date.now().toString(36)}_${idx}`, name: call.name, arguments: call.arguments as ToolCall["arguments"] };
            message.content.push(toolCall);
            stream.push({ type: "toolcall_start", contentIndex: idx, partial: message });
            stream.push({ type: "toolcall_end", contentIndex: idx, toolCall, partial: message });
          });
          message.stopReason = "toolUse";
          stream.push({ type: "done", reason: "toolUse", message });
        } else {
          message.content.push({ type: "text", text: decision.reply });
          stream.push({ type: "text_start", contentIndex: 0, partial: message });
          stream.push({ type: "text_delta", contentIndex: 0, delta: decision.reply, partial: message });
          stream.push({ type: "text_end", contentIndex: 0, content: decision.reply, partial: message });
          stream.push({ type: "done", reason: "stop", message });
        }
        stream.end(message);
      } catch (err) {
        const aborted = Boolean(options?.signal?.aborted);
        message.stopReason = aborted ? "aborted" : "error";
        message.errorMessage = err instanceof Error ? err.message : String(err);
        stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
        stream.end(message);
      }
    })();
    return stream;
  };
}

/** Register with Flue: `setProvider(factoryCliProvider())`, then `useModel("factory-cli/auto")`. */
export function factoryCliProvider({ run = defaultRunner }: { run?: CliRunner } = {}) {
  const stream = streamWith(run);
  return createProvider({
    id: CLI_PROVIDER_ID,
    name: "Factory CLIs (OAuth subscriptions)",
    baseUrl: "local://factory-cli",
    // Keyless: every CLI authenticates with its own OAuth login.
    auth: { apiKey: { name: "CLI OAuth login (no API key)", resolve: async () => ({ auth: {} }) } },
    models: DRIVER_MODELS.map((id) => ({
      id,
      name: id === "auto" ? "Factory CLI failover chain" : `${id} CLI`,
      api: CLI_API,
      provider: CLI_PROVIDER_ID,
      baseUrl: "local://factory-cli",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 32_000,
    })) as Model<string>[],
    api: { stream, streamSimple: stream } as ProviderStreams,
  } as Parameters<typeof createProvider>[0]);
}
