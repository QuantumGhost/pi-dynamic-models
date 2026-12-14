export enum KnownWireApi {
  OpenAICompletions = "openai-completions",
  OpenAIResponses = "openai-responses",
  AnthropicMessages = "anthropic-messages",
}

export enum InputModality {
  Text = "text",
  Image = "image",
}

export enum ThinkingEffort {
  Off = "off",
  Minimal = "minimal",
  Low = "low",
  Medium = "medium",
  High = "high",
  XHigh = "xhigh",
  Max = "max",
}

export enum RemoteModelType {
  Chat = "chat",
  Model = "model",
  Embedding = "embedding",
  Decision = "decision",
  Classifier = "classifier",
  Image = "image",
  Audio = "audio",
  Moderation = "moderation",
  Rerank = "rerank",
}

export enum ConfigValueKind {
  Command = "command",
  Template = "template",
}

export enum TemplatePartKind {
  Literal = "literal",
  Env = "env",
}

export enum FallbackMetadataField {
  ContextWindow = "contextWindow",
  MaxTokens = "maxTokens",
  Reasoning = "reasoning",
  Input = "input",
}

export const ACTIVE_THINKING_EFFORTS = [
  ThinkingEffort.Minimal,
  ThinkingEffort.Low,
  ThinkingEffort.Medium,
  ThinkingEffort.High,
  ThinkingEffort.XHigh,
  ThinkingEffort.Max,
] as const;

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 16_384;
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
