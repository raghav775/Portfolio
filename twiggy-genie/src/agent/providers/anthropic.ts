import Anthropic from '@anthropic-ai/sdk';
import type { LlmMessage, LlmProvider, LlmStep, LlmTool, Usage } from './types.js';

/** USD per million tokens: input, output, cache read. Cache writes cost 1.25x input. */
const PRICES: Record<string, [number, number, number]> = {
  'claude-opus-5-6': [4, 20, 0.2],
  'claude-sonnet-5-6': [2, 10, 0.1],
  'claude-haiku-5-5': [0.1, 0.5, 0.01],
};

export class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic';
  private readonly client: Anthropic;
  constructor(
    readonly model: string,
    private readonly effort: 'low' | 'medium' | 'high',
    options: { apiKey?: string | undefined; baseURL?: string | undefined; timeout: number },
  ) {
    this.client = new Anthropic({
      timeout: options.timeout,
      maxRetries: 2,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
    });
  }

  async step(req: {
    system: string;
    tools: LlmTool[];
    messages: LlmMessage[];
    onText: (d: string) => void;
    signal: AbortSignal;
  }): Promise<LlmStep> {
    const stream = this.client.beta.messages.stream(
      {
        model: this.model,
        max_tokens: 16_000,
        output_config: { effort: this.effort },
        // System prompt and tools are identical on every request, so they are read from cache.
        cache_control: { type: 'ephemeral' },
        system: req.system,
        tools: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
        })),
        messages: req.messages.map(toParam),
        // If a safety classifier declines by mistake, the API retries on another model in the same call.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      },
      { signal: req.signal },
    );
    stream.on('text', req.onText);
    const m = await stream.finalMessage();
    const calls = m.content.filter((b) => b.type === 'tool_use');
    return {
      text: m.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join(''),
      // Calls are only trustworthy when the model stopped in order to make them.
      toolCalls:
        m.stop_reason === 'tool_use'
          ? calls.map((b) => ({
              id: b.id,
              name: b.name,
              input: (b.input ?? {}) as Record<string, unknown>,
            }))
          : [],
      raw: m.content,
      stop:
        m.stop_reason === 'tool_use'
          ? 'tools'
          : m.stop_reason === 'end_turn' || m.stop_reason === 'stop_sequence'
            ? 'end'
            : m.stop_reason === 'refusal'
              ? 'refused'
              : 'truncated',
      usage: this.usage(m.usage),
    };
  }

  private usage(u: Anthropic.Beta.BetaUsage): Usage {
    const [input, output, cached] = PRICES[this.model] ?? [0, 0, 0];
    const write = u.cache_creation_input_tokens ?? 0;
    const read = u.cache_read_input_tokens ?? 0;
    return {
      inputTokens: u.input_tokens + write + read,
      outputTokens: u.output_tokens,
      costUsd:
        (u.input_tokens * input + write * input * 1.25 + read * cached + u.output_tokens * output) /
        1e6,
    };
  }
}

function toParam(m: LlmMessage): Anthropic.Beta.BetaMessageParam {
  if (m.role === 'user') return { role: 'user', content: m.text };
  if (m.role === 'assistant')
    return {
      role: 'assistant',
      content: (m.raw as Anthropic.Beta.BetaContentBlockParam[] | undefined) ?? m.text,
    };
  return {
    role: 'user',
    content: m.results.map((r) => ({
      type: 'tool_result' as const,
      tool_use_id: r.id,
      content: r.content,
      is_error: r.isError,
    })),
  };
}
