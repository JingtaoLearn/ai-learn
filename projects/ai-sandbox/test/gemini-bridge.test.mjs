import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createOpenAISseToGeminiSseTranslator,
  geminiRequestToOpenAIChat,
  normalizeGeminiReasoningEffort,
  openAIChatToGeminiResponse,
} from '../src/gemini-bridge.mjs';
import { extractRequestEffort, normalizeGeminiUsage } from '../src/telemetry.mjs';

describe('Gemini native <-> OpenAI Chat Completions bridge (Antigravity CLI)', () => {
  it('converts Gemini turns including role:"model" functionResponse and tools into valid OpenAI Chat messages', () => {
    const out = geminiRequestToOpenAIChat(
      {
        systemInstruction: { parts: [{ text: 'Be helpful.' }] },
        contents: [
          { role: 'user', parts: [{ text: 'Write a file.' }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'call_1', name: 'write_file', args: { Path: '/workspace/a.txt', Content: 'hi' } } }],
          },
          // Antigravity CLI emits functionResponse with role: "model"
          {
            role: 'model',
            parts: [{ functionResponse: { id: 'call_1', name: 'write_file', response: { ok: true } } }],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'write_file',
                description: 'Write file',
                parameters: {
                  type: 'OBJECT',
                  properties: { Path: { type: 'STRING', nullable: true } },
                  required: ['Path'],
                },
              },
            ],
          },
        ],
        generationConfig: { maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: 'LOW' } },
      },
      'gemini-4-neon',
      { stream: true }
    );

    assert.equal(out.model, 'gemini-4-neon');
    assert.equal(out.stream, true);
    assert.equal(out.stream_options?.include_usage, true);
    assert.equal(out.messages.length, 4);
    assert.equal(out.messages[0].role, 'system');
    assert.equal(out.messages[1].role, 'user');
    assert.equal(out.messages[2].role, 'assistant');
    assert.equal(out.messages[2].tool_calls[0].id, 'call_1');
    assert.equal(out.messages[3].role, 'tool');
    assert.equal(out.messages[3].tool_call_id, 'call_1');
    assert.equal(out.tools[0].function.parameters.type, 'object');
    assert.equal(out.tools[0].function.parameters.properties.Path.type, 'string');
    assert.equal(out.tools[0].function.parameters.properties.Path.nullable, undefined);
    assert.equal(out.reasoning_effort, 'low');
    assert.deepEqual(out.allowed_openai_params, ['reasoning_effort']);
  });

  it('normalizes Gemini 4 reasoning_effort per model capability (neon/hydrogen vs carbon/argon)', () => {
    assert.equal(normalizeGeminiReasoningEffort('XHIGH', 'gemini-4-neon'), 'xhigh');
    assert.equal(normalizeGeminiReasoningEffort('max', 'gemini-4-neon'), 'xhigh');
    assert.equal(normalizeGeminiReasoningEffort('xhigh', 'gemini-4-hydrogen'), 'xhigh');
    assert.equal(normalizeGeminiReasoningEffort('xhigh', 'gemini-4-carbon'), 'high');
    assert.equal(normalizeGeminiReasoningEffort('max', 'gemini-4-carbon'), 'high');
    assert.equal(normalizeGeminiReasoningEffort('minimal', 'gemini-4-neon'), 'low');
    assert.equal(normalizeGeminiReasoningEffort('none', 'gemini-4-neon'), null);
  });

  it('translates streaming OpenAI SSE (text + tool_calls + usage) into Gemini SSE frames', () => {
    const translator = createOpenAISseToGeminiSseTranslator();
    const c1 = translator.push(
      Buffer.from(
        'data: {"model":"gemini-4-neon","choices":[{"index":0,"delta":{"content":"Working..."}}]}\n\n' +
          'data: {"model":"gemini-4-neon","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"write_file","arguments":"{\\"Path\\":"}}]}}]}\n\n' +
          'data: {"model":"gemini-4-neon","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
          'data: {"model":"gemini-4-neon","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens_details":{"reasoning_tokens":5}}}\n\n' +
          'data: [DONE]\n\n'
      )
    );
    const c2 = translator.finish();
    const combined = c1 + c2;

    assert.ok(combined.includes('"text":"Working..."'));
    assert.ok(combined.includes('"name":"write_file"'));
    assert.ok(combined.includes('"Path":"a.txt"'));
    assert.ok(combined.includes('"promptTokenCount":100'));
    assert.ok(combined.includes('"cachedContentTokenCount":40'));
    assert.ok(combined.includes('"thoughtsTokenCount":5'));
  });

  it('translates non-streaming OpenAI Chat response and extracts Gemini effort/usage', () => {
    const resp = openAIChatToGeminiResponse({
      model: 'gemini-4-carbon',
      choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    });
    assert.equal(resp.candidates[0].content.parts[0].text, 'OK');
    assert.equal(resp.usageMetadata.promptTokenCount, 50);

    assert.equal(
      extractRequestEffort({ generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } }),
      'xhigh'
    );
    const norm = normalizeGeminiUsage({
      promptTokenCount: 200,
      cachedContentTokenCount: 150,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 30,
      totalTokenCount: 250,
    });
    assert.equal(norm.uncachedInputTokens, 50);
    assert.equal(norm.cacheReadTokens, 150);
    assert.equal(norm.outputTokens, 50);
    assert.equal(norm.reasoningTokens, 30);
  });
});
