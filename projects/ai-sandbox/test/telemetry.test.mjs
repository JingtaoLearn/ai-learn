import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calculateTokenCost,
  lookupModelPricing,
  parseLiteLLMModelInfo,
} from '../src/pricing.mjs';
import {
  computeCacheHitRate,
  createResponseTelemetryTap,
  extractRequestEffort,
  formatRunTelemetry,
} from '../src/telemetry.mjs';

describe('LiteLLM pricing parser & cost math', () => {
  it('parses /model/info and calculates uncached, cache-read, cache-write, and output USD', () => {
    const map = parseLiteLLMModelInfo({
      data: [
        {
          model_name: 'gpt-6.1-sol',
          model_info: {
            input_cost_per_token: 2e-6,
            output_cost_per_token: 1e-5,
            cache_read_input_token_cost: 1e-7,
            cache_creation_input_token_cost: 2.5e-6,
          },
        },
      ],
    });

    const pricing = lookupModelPricing(map, 'openai/gpt-6.1-sol');
    assert.ok(pricing);
    assert.equal(pricing.inputCostPerToken, 2e-6);
    assert.equal(pricing.cacheReadCostPerToken, 1e-7);

    // 1000 total input = 200 uncached + 600 cache read + 200 cache write; 100 output
    const cost = calculateTokenCost(
      {
        inputTokens: 1000,
        uncachedInputTokens: 200,
        cacheReadTokens: 600,
        cacheWriteTokens: 200,
        outputTokens: 100,
      },
      pricing
    );
    assert.equal(cost.available, true);
    assert.ok(Math.abs(cost.inputUsd - 0.0004) < 1e-12);
    assert.ok(Math.abs(cost.cacheReadUsd - 0.00006) < 1e-12);
    assert.ok(Math.abs(cost.cacheWriteUsd - 0.0005) < 1e-12);
    assert.ok(Math.abs(cost.outputUsd - 0.001) < 1e-12);
    assert.ok(Math.abs(cost.totalUsd - 0.00196) < 1e-12);
  });
});

describe('Protocol telemetry extraction (SSE & JSON)', () => {
  it('extracts effort from OpenAI Responses, Chat Completions, and Anthropic payloads', () => {
    assert.equal(extractRequestEffort({ reasoning: { effort: 'max' } }), 'max');
    assert.equal(extractRequestEffort({ reasoning_effort: 'high' }), 'high');
    assert.equal(extractRequestEffort({ output_config: { effort: 'medium' } }), 'medium');
    assert.equal(extractRequestEffort({ thinking: { type: 'enabled', budget_tokens: 4096 } }), 'budget:4096');
    assert.equal(extractRequestEffort({ model: 'gpt-6-luna' }), null);
  });

  it('taps streaming OpenAI Responses SSE for usage, cache, reasoning tokens, and effort', () => {
    const tap = createResponseTelemetryTap({
      pathname: '/v1/responses',
      contentType: 'text/event-stream; charset=utf-8',
    });

    tap.push(
      Buffer.from(
        'data: {"type":"response.created","response":{"id":"r1","model":"gpt-6.1-sol","reasoning":{"effort":"max"}}}\n\n'
      )
    );
    tap.push(
      Buffer.from(
        'data: {"type":"response.completed","response":{"id":"r1","model":"gpt-6.1-sol","reasoning":{"effort":"max"},"usage":{"input_tokens":1000,"input_tokens_details":{"cached_tokens":700,"cache_write_tokens":100},"output_tokens":150,"output_tokens_details":{"reasoning_tokens":90},"total_tokens":1150}}}\n\n'
      )
    );

    const out = tap.finish();
    assert.equal(out.hasUsage, true);
    assert.equal(out.responseModel, 'gpt-6.1-sol');
    assert.equal(out.responseEffort, 'max');
    assert.equal(out.usage.inputTokens, 1000);
    assert.equal(out.usage.uncachedInputTokens, 200);
    assert.equal(out.usage.cacheReadTokens, 700);
    assert.equal(out.usage.cacheWriteTokens, 100);
    assert.equal(out.usage.outputTokens, 150);
    assert.equal(out.usage.reasoningTokens, 90);
    assert.equal(computeCacheHitRate(out.usage), 70);
  });

  it('bills a failed Responses stream that reports usage and names the event that ended a stream without it', () => {
    const failed = createResponseTelemetryTap({
      pathname: '/v1/responses',
      contentType: 'text/event-stream',
      requireCompleteUsage: true,
    });
    failed.push(Buffer.from(
      'data: {"type":"response.failed","response":{"model":"gpt-6.1-sol","usage":{"input_tokens":400,"output_tokens":12,"total_tokens":412}}}\n\n'
    ));
    assert.equal(failed.hasFinalUsage, true);
    assert.equal(failed.finish().hasUsage, true);

    const cut = createResponseTelemetryTap({
      pathname: '/v1/responses',
      contentType: 'text/event-stream',
      requireCompleteUsage: true,
    });
    cut.push(Buffer.from('data: {"type":"response.created","response":{"model":"gpt-6.1-sol"}}\n\n'));
    cut.push(Buffer.from('data: {"type":"error","code":"server_error","message":"upstream reset"}\n\n'));
    const out = cut.finish();
    assert.equal(out.hasUsage, false);
    assert.equal(out.terminalEvent, 'error');
  });

  it('taps streaming Anthropic /v1/messages SSE combining message_start and message_delta', () => {
    const tap = createResponseTelemetryTap({
      pathname: '/v1/messages',
      contentType: 'text/event-stream',
    });

    tap.push(
      Buffer.from(
        'event: message_start\ndata: {"type":"message_start","message":{"model":"gpt-6.1-sol","usage":{"input_tokens":50,"cache_creation_input_tokens":120,"cache_read_input_tokens":800,"output_tokens":1}}}\n\n'
      )
    );
    tap.push(
      Buffer.from(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n'
      )
    );

    assert.equal(tap.hasFinalUsage, false);
    tap.push(Buffer.from('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
    assert.equal(tap.hasFinalUsage, true);
    const out = tap.finish();
    assert.equal(out.hasUsage, true);
    assert.equal(out.responseModel, 'gpt-6.1-sol');
    assert.equal(out.usage.uncachedInputTokens, 50);
    assert.equal(out.usage.cacheWriteTokens, 120);
    assert.equal(out.usage.cacheReadTokens, 800);
    assert.equal(out.usage.inputTokens, 970);
    assert.equal(out.usage.outputTokens, 42);
    assert.equal(out.usage.totalTokens, 1012);
  });

  it('recognizes a split Chat Completions terminator only with complete usage', () => {
    const tap = createResponseTelemetryTap({ pathname: '/v1/chat/completions', contentType: 'text/event-stream' });
    tap.push(Buffer.from('data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":3}}\n\n'));
    tap.push(Buffer.from('data: [DO'));
    assert.equal(tap.hasFinalUsage, false);
    tap.push(Buffer.from('NE]\r\n\r\n'));
    assert.equal(tap.hasFinalUsage, true);
    assert.equal(tap.finish().usage.totalTokens, 23);
  });

  it('keeps waiting for usage when a terminator follows partial counts', () => {
    const messages = createResponseTelemetryTap({ pathname: '/v1/messages', contentType: 'text/event-stream' });
    messages.push(Buffer.from('data: {"type":"message_start","message":{"usage":{"input_tokens":20}}}\n\ndata: {"type":"message_stop"}\n\n'));
    assert.equal(messages.hasFinalUsage, false);
    const chat = createResponseTelemetryTap({ pathname: '/v1/chat/completions', contentType: 'text/event-stream' });
    chat.push(Buffer.from('data: {"usage":{"prompt_tokens":20}}\n\ndata: [DONE]\n\n'));
    assert.equal(chat.hasFinalUsage, false);
  });

  it('formats a concise human-readable telemetry summary', () => {
    const text = formatRunTelemetry({
      cli: 'copilot',
      exitCode: 0,
      durationMs: 12340,
      model: 'gpt-6.1-sol',
      modelsUsed: ['gpt-6.1-sol'],
      effortsObserved: ['max'],
      usage: {
        inputTokens: 10000,
        uncachedInputTokens: 2000,
        cacheReadTokens: 7000,
        cacheWriteTokens: 1000,
        cacheHitRate: 70,
        outputTokens: 500,
        reasoningTokens: 300,
        totalTokens: 10500,
      },
      cost: { totalUsd: 0.0122, source: 'litellm_model_info' },
      proxy: { allowedRequests: 3, blockedAuthRequests: 0, blockedPathRequests: 0, blockedModelRequests: 0 },
    });
    assert.ok(text.includes('gpt-6.1-sol'));
    assert.ok(text.includes('Effort: max'));
    assert.ok(text.includes('cache_hit=70%'));
    assert.ok(text.includes('$0.012200'));
  });
});
