/** Everything Genie needs from a model vendor. Business rules live elsewhere, so models are interchangeable. */
export interface LlmTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface LlmToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}
export type LlmMessage =
  | { role: 'user'; text: string }
  /** `raw` is the vendor's own representation, replayed unchanged within a turn. */
  | { role: 'assistant'; text: string; raw?: unknown }
  | { role: 'tool'; results: { id: string; content: string; isError: boolean }[] };
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}
export interface LlmStep {
  text: string;
  toolCalls: LlmToolCall[];
  raw: unknown;
  stop: 'end' | 'tools' | 'refused' | 'truncated';
  usage: Usage;
}
export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  step(req: {
    system: string;
    tools: LlmTool[];
    messages: LlmMessage[];
    onText: (delta: string) => void;
    signal: AbortSignal;
  }): Promise<LlmStep>;
}
