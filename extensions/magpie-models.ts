import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface ServerModel {
  id: string;
  display_name?: string;
  magpie_label?: string;
  native_endpoints?: string[];
  context_window?: number;
  context_length?: number;
  max_output_tokens?: number;
  modalities?: { input?: string[] };
  reasoning?: boolean;
  reasoning_levels?: string[];
  pricing?: Record<string, string>;
}

export default async function (pi: ExtensionAPI) {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const modelsPath = join(agentDir, "models.json");
  const apiKeyPath = join(agentDir, "magpie-api-key");
  if (!existsSync(modelsPath) || !existsSync(apiKeyPath)) return;

  const { providers } = JSON.parse(await readFile(modelsPath, "utf8"));
  const config = providers?.magpie;
  if (!config) return;

  async function discover(signal: AbortSignal) {
    const apiKey = (await readFile(apiKeyPath, "utf8")).trim();
    const response = await fetch(`${config.baseUrl.replace(/\/$/, "")}/models`, {
      headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": "pi-magpie", Accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error(`Magpie model discovery: HTTP ${response.status}`);
    const payload = await response.json() as { data: ServerModel[] };
    if (!Array.isArray(payload.data) || payload.data.length === 0 ||
        payload.data.some((model) => typeof model.id !== "string" || !model.id)) {
      throw new Error("Magpie returned an invalid or empty model catalog");
    }
    return payload.data.map((model) => {
      const levels = model.reasoning_levels ?? [];
      const thinkingLevelMap = Object.fromEntries(
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => {
          const effort = level === "off" ? "none" : level;
          return [level, levels.includes(effort) ? effort : null];
        }),
      );
      // Magpie reports prices per token; Pi expects USD per million tokens.
      const price = (field: string) => Number(model.pricing?.[field] ?? 0) * 1_000_000;
      return {
        id: model.id,
        name: `${model.magpie_label ?? model.display_name ?? model.id} (Magpie)`,
        api: model.native_endpoints?.includes("/v1/responses") &&
          !model.native_endpoints.includes("/v1/chat/completions")
          ? "openai-responses" as const : "openai-completions" as const,
        reasoning: model.reasoning ?? false,
        thinkingLevelMap,
        input: (model.modalities?.input ?? ["text"]).filter(
          (modality): modality is "text" | "image" => modality === "text" || modality === "image",
        ),
        contextWindow: model.context_window ?? model.context_length ?? 128000,
        maxTokens: model.max_output_tokens ?? 16384,
        cost: {
          input: price("prompt"), output: price("completion"),
          cacheRead: price("input_cache_read"), cacheWrite: price("input_cache_write"),
        },
      };
    });
  }

  // An unreachable Magpie must not block startup; refreshModels picks the catalog up later.
  let models: Awaited<ReturnType<typeof discover>> = [];
  try {
    models = await discover(new AbortController().signal);
  } catch (error) {
    const message = `Magpie unavailable, starting without its models: ${(error as Error).message}`;
    pi.on("session_start", (_event, ctx) => ctx.ui.notify(message, "warning"));
  }

  pi.registerProvider("magpie", {
    name: config.name,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    api: "openai-completions",
    models,
    refreshModels: ({ signal }) => discover(signal),
  });
}
