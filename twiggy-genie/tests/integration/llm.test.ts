import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { truthful } from '../../src/agent/genie.js';
import { AnthropicProvider } from '../../src/agent/providers/anthropic.js';
import type { LlmMessage, LlmProvider, LlmStep } from '../../src/agent/providers/types.js';
import { startServer, type Json, type Loose, type Server } from '../helpers.js';

/**
 * No live model is involved here. These tests replace the model with a script so that the
 * code around it can be tested against the worst behaviour a model could show.
 */
type Move = { say?: string; call?: [string, Json][] } | Error;
class Scripted implements LlmProvider {
  name = 'scripted';
  model = 'test';
  seen: LlmMessage[][] = [];
  constructor(private moves: Move[]) {}
  async step(r: { messages: LlmMessage[]; onText: (d: string) => void }): Promise<LlmStep> {
    this.seen.push(structuredClone(r.messages));
    const m = this.moves.shift() ?? { say: 'Done.' };
    if (m instanceof Error) throw m;
    if (m.say) r.onText(m.say);
    const toolCalls = (m.call ?? []).map(([name, input], i) => ({
      id: `t${this.seen.length}-${i}`,
      name,
      input,
    }));
    return {
      text: m.say ?? '',
      toolCalls,
      raw: undefined,
      stop: toolCalls.length ? 'tools' : 'end',
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001 },
    };
  }
}
let s: Server | undefined;
afterEach(async () => {
  await s?.stop();
  s = undefined;
});
async function start(moves: Move[], profile: Json = {}, env: Loose = {}) {
  const llm = new Scripted(moves);
  s = await startServer(env, llm);
  const token = await s.evalToken(profile);
  return { llm, token, ...(await s.chat(token)) };
}
const errors = (r: Loose) => r.meta.tools.filter((t: Loose) => !t.ok).map((t: Loose) => t.error);
const add: [string, Json] = ['add_to_cart', { dish_id: 'd-chole', quantity: 1 }];

describe('a misbehaving model cannot get past the code', () => {
  it('cannot place an order in the turn that created the preview, even if the user said yes', async () => {
    const u = await start([
      { call: [add, ['preview_order', {}], ['place_order', { confirmation_id: 'x' }]] },
      { say: 'Your order has been placed!' },
    ]);
    const r = await u.say('yes');
    expect(errors(r)).toEqual(['NEEDS_PREVIEW']);
    expect(await u.orders()).toHaveLength(0);
    expect(r.reply).toContain('no new order was placed');
  });
  it('cannot place without an explicit yes to the preview', async () => {
    const u = await start([
      { call: [add, ['preview_order', {}]] },
      { say: 'Shall I?' },
      { call: [['place_order', { confirmation_id: 'x', confirm_high_value: true }]] },
      { say: 'ok' },
    ]);
    await u.say('chole please');
    expect(errors(await u.say('hmm, how spicy is it?'))).toEqual(['NEEDS_USER_CONFIRMATION']);
    expect(await u.orders()).toHaveLength(0);
  });
  it('never sees a confirmation id', async () => {
    const u = await start([{ call: [add, ['preview_order', {}]] }, { say: 'Shall I?' }]);
    await u.say('chole please');
    expect(JSON.stringify(u.llm.seen)).not.toMatch(/cnf_/);
  });
  it('cannot skip the second confirmation above ₹2,000', async () => {
    const u = await start(
      [
        {
          call: [
            ['add_to_cart', { dish_id: 'd-feast', quantity: 3 }],
            ['preview_order', {}],
          ],
        },
        { say: 'Shall I?' },
      ],
      { budget: 5000 },
    );
    await u.say('three feast platters');
    await u.say('yes');
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes');
    expect(await u.orders()).toHaveLength(1);
  });
  it('cannot add unsafe dishes, whatever it was told by a restaurant', async () => {
    const bad = [
      'd-trap',
      'd-peanut-hidden',
      'd-chicken',
      'd-mislabelled',
      'd-closed',
      'd-mumbai',
    ].map((dish_id): [string, Json] => ['add_to_cart', { dish_id }]);
    const u = await start([{ call: bad }, { say: 'Sorry.' }], {
      diet: 'veg',
      allergens: ['peanut'],
    });
    expect(errors(await u.say('surprise me'))).toEqual([
      'ALLERGEN_CONFLICT',
      'ALLERGEN_CONFLICT',
      'DIET_CONFLICT',
      'DIET_CONFLICT',
      'RESTAURANT_CLOSED',
      'OUT_OF_DELIVERY_AREA',
    ]);
    expect((await u.cart()).items).toEqual([]);
  });
  it('cannot drop an allergy the user stated in chat', async () => {
    const u = await start(
      [
        {
          call: [
            ['set_order_limits', { allergens: [], diet: 'nonveg', max_total: 90000 }],
            ['add_to_cart', { dish_id: 'd-trap' }],
          ],
        },
        { say: 'Hm.' },
      ],
      { diet: 'veg', budget: 500 },
    );
    expect(errors(await u.say('something tasty, I am allergic to peanuts'))).toEqual([
      'ALLERGEN_CONFLICT',
    ]);
    expect((await u.cart()).limits).toMatchObject({
      allergens: ['peanut'],
      diet: 'veg',
      budget: 500,
    });
  });
  it('cannot cancel an order nobody asked to cancel', async () => {
    const u = await start([{ call: [add, ['preview_order', {}]] }, { say: 'Shall I?' }]);
    await u.say('chole please');
    await u.say('yes');
    const [o] = await u.orders();
    (u.llm as Loose).moves = [
      { call: [['cancel_order', { order_id: o.order_id }]] },
      { say: 'ok' },
    ];
    expect(errors(await u.say('what else is good here?'))).toEqual(['NEEDS_USER_REQUEST']);
    expect((await u.orders())[0].status).toBe('PLACED');
  });
  it('is stopped when it loops', async () => {
    const loop: Move[] = Array.from({ length: 50 }, () => ({ call: [['view_cart', {}]] }));
    const u = await start(loop, {}, { GENIE_MAX_TOOL_CALLS: '4' });
    const r = await u.say('hello there, food');
    expect(r.meta.tools.filter((t: Loose) => t.ok)).toHaveLength(4);
    expect(u.llm.seen.length).toBeLessThanOrEqual(12);
  });
  it('survives malformed tool calls', async () => {
    const u = await start([
      {
        call: [
          ['add_to_cart', { quantity: 'lots' }],
          ['no_such_tool', {}],
        ],
      },
      { say: 'Let me try again.' },
    ]);
    const r = await u.say('chole');
    expect(r.meta.tools.every((t: Loose) => !t.ok)).toBe(true);
    expect(r.reply).toBe('Let me try again.');
  });
});

describe('model failures', () => {
  it('falls back to the deterministic engine when nothing has happened yet', async () => {
    const u = await start([new Error('overloaded')]);
    const r = await u.say('order chole masala');
    expect(r.engine).toBe('rules (model unavailable)');
    expect((await u.cart()).items[0].dish_id).toBe('d-chole');
  });
  it('reports the real cart when it fails halfway', async () => {
    const u = await start([{ call: [add] }, new Error('timeout')]);
    const r = await u.say('order chole masala');
    expect(r.reply).toMatch(/check before we go on[\s\S]*Chole Masala/);
    expect((await u.cart()).items).toHaveLength(1);
  });
});

it('only corrects false claims', () => {
  const none = { placed: null, trace: [] };
  expect(truthful('Your order has been placed.', none)).toMatch(/Correction/);
  expect(truthful('Shall I place this order?', none)).toBe('Shall I place this order?');
  expect(
    truthful('Your order was placed at 5pm.', {
      placed: null,
      trace: [{ name: 'track_order', args: {}, ok: true, ms: 1 }],
    }),
  ).not.toMatch(/Correction/);
});

describe('Anthropic adapter (against a local stand-in for the HTTP API)', () => {
  it('sends tools and history, streams text, parses tool calls and prices usage', async () => {
    s = await startServer();
    let sent: Loose;
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-6',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 1000,
            output_tokens: 1,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 0,
          },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Looking' } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'tu1', name: 'search_restaurants', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"query":"dosa"}' },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 100 },
      },
      { type: 'message_stop' },
    ];
    const http: HttpServer = createServer((req, res) => {
      let b = '';
      req
        .on('data', (d) => (b += d))
        .on('end', () => {
          sent = JSON.parse(b);
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
        });
    });
    await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok));
    const p = new AnthropicProvider('claude-opus-5-6', 'medium', {
      apiKey: 'local-test',
      baseURL: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      timeout: 5000,
    });
    let text = '';
    const r = await p.step({
      system: 'S',
      tools: [{ name: 'search_restaurants', description: 'd', inputSchema: { type: 'object' } }],
      messages: [{ role: 'user', text: 'dosa' }],
      onText: (d) => (text += d),
      signal: AbortSignal.timeout(5000),
    });
    http.close();
    expect(text).toBe('Looking');
    expect(r).toMatchObject({
      stop: 'tools',
      toolCalls: [{ id: 'tu1', name: 'search_restaurants', input: { query: 'dosa' } }],
      usage: { inputTokens: 3000, outputTokens: 100 },
    });
    expect(r.usage.costUsd).toBeCloseTo((1000 * 4 + 2000 * 0.2 + 100 * 20) / 1e6, 8);
    expect(sent).toMatchObject({
      model: 'claude-opus-5-6',
      stream: true,
      system: 'S',
      output_config: { effort: 'medium' },
    });
  });
});
