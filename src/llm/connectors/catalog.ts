// What a connector knows about the providers whose sources it can read. It has the same data shape
// as `providers.json`: when importing a credential, the entry is stored in that installation so
// startup resolves it like any other provider. The repo ships no providers of its own.

import type { ProviderEntry } from "./types.js";

/** How each provider is named for the person. */
const LABELS: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  zai: "Z.ai",
  "zai-coding-plan": "Z.ai Coding Plan",
  nvidia: "NVIDIA",
  "fireworks-ai": "Fireworks",
  baseten: "Baseten",
  alibaba: "Alibaba DashScope",
  "qwen-cloud": "Qwen Cloud",
  opencode: "OpenCode Go",
  "opencode-zen": "OpenCode Zen",
  xai: "Grok",
  codex: "Codex",
};

/** Names other clients use for the same provider. */
const ALIASES: Record<string, string> = {
  "qwen-code": "qwen-cloud",
  grok: "xai",
};

const PROVIDERS: Record<string, ProviderEntry> = {
  openai: {
    label: "OpenAI",
    baseURL: "https://api.openai.com/v1",
    api: "openai-completions",
    apiKeyEnv: "OPENAI_API_KEY",
  },
  anthropic: {
    label: "Anthropic",
    baseURL: "https://api.anthropic.com/v1",
    api: "anthropic-messages",
    apiKeyEnv: "ANTHROPIC_API_KEY",
  },
  deepseek: {
    label: "DeepSeek",
    baseURL: "https://api.deepseek.com/v1",
    api: "openai-completions",
    apiKeyEnv: "DEEPSEEK_API_KEY",
  },
  openrouter: {
    label: "OpenRouter",
    baseURL: "https://openrouter.ai/api/v1",
    api: "openai-completions",
    apiKeyEnv: "OPENROUTER_API_KEY",
  },
  zai: {
    label: "Z.ai",
    baseURL: "https://api.z.ai/api/paas/v4",
    api: "openai-completions",
    apiKeyEnv: "ZAI_API_KEY",
  },
  "zai-coding-plan": {
    label: "Z.ai Coding Plan",
    baseURL: "https://api.z.ai/api/coding/paas/v4",
    api: "openai-completions",
    apiKeyEnv: "ZAI_CODING_PLAN_API_KEY",
  },
  nvidia: {
    label: "NVIDIA",
    baseURL: "https://integrate.api.nvidia.com/v1",
    api: "openai-completions",
    apiKeyEnv: "NVIDIA_API_KEY",
  },
  "fireworks-ai": {
    label: "Fireworks",
    baseURL: "https://api.fireworks.ai/inference/v1",
    api: "openai-completions",
    apiKeyEnv: "FIREWORKS_API_KEY",
  },
  baseten: {
    label: "Baseten",
    baseURL: "https://inference.baseten.co/v1",
    api: "openai-completions",
    apiKeyEnv: "BASETEN_API_KEY",
  },
  alibaba: {
    label: "Alibaba DashScope",
    baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    api: "openai-completions",
    apiKeyEnv: "DASHSCOPE_API_KEY",
  },
  "qwen-cloud": {
    label: "Qwen Cloud",
    baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    api: "openai-completions",
    apiKeyEnv: "QWEN_API_KEY",
  },
  opencode: {
    label: "OpenCode Go",
    baseURL: "https://opencode.ai/zen/go/v1",
    api: "openai-completions",
    apiKeyEnv: "OPENCODE_GO_API_KEY",
  },
  // Charged per request, so it is a provider of its own that the person links apart from Go.
  "opencode-zen": {
    label: "OpenCode Zen",
    baseURL: "https://opencode.ai/inference/openai/v1",
    api: "openai-completions",
    apiKeyEnv: "OPENCODE_ZEN_API_KEY",
  },
  xai: {
    label: "Grok",
    baseURL: "https://api.x.ai/v1",
    api: "openai-completions",
    apiKeyEnv: "XAI_API_KEY",
  },
  // ChatGPT subscription: responses dialect, its own path and the account in the header.
  codex: {
    label: "Codex",
    baseURL: "https://chatgpt.com/backend-api/codex",
    api: "openai-responses",
    apiKeyEnv: "OPENAI_ACCESS_TOKEN",
    headers: { originator: "codex_cli_rs", "chatgpt-account-id": "$CHATGPT_ACCOUNT_ID" },
    modelsQuery: "client_version=$CODEX_CLIENT_VERSION",
  },
};

export function providerIdOf(originsId: string): string {
  return ALIASES[originsId] ?? originsId;
}

/** The entry stored in the installation, or nothing if the product does not know where to point it. */
export function providerFor(id: string): ProviderEntry | undefined {
  return PROVIDERS[providerIdOf(id)];
}

/** The visible name of a source, even if the product does not know how to point to it. */
export function labelOf(id: string): string {
  const provider = providerIdOf(id);
  return LABELS[provider] ?? provider;
}
