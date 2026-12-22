/**
 * Minimal live GroqCloud check with synthetic content (one inference request).
 * Prints only: provider, model, authentication result, response result, latency and token usage.
 *   npx tsx scripts/groq-smoke.ts
 */
import { loadConfig } from '../server/config';
import { GroqProvider } from '../server/groq';
import { registerSecret } from '../server/log';
import { RequestScheduler } from '../src/agent/scheduler';

async function main() {
  const cfg = loadConfig();
  registerSecret(cfg.groqApiKey);
  const scheduler = new RequestScheduler({ ...cfg.limits, reserveRequests: 0 });
  const groq = new GroqProvider({ apiKey: cfg.groqApiKey, model: cfg.groqModel, baseUrl: cfg.groqBaseUrl, reasoningEffort: 'low' }, scheduler);
  console.log(`Provider: ${groq.provider}`);
  console.log(`Model: ${cfg.groqModel}`);
  const v = await groq.verify();
  console.log(`Authentication: ${v.ok ? 'success' : `failure (${v.code}: ${v.message})`} [models endpoint, ${v.latencyMs} ms${v.contextWindow ? `, context window ${v.contextWindow}` : ''}]`);
  if (!v.ok) process.exit(1);
  try {
    const r = await groq.chat({
      role: 'requirements-analyst',
      purpose: 'smoke-test',
      messages: [
        { role: 'system', content: 'You are a connectivity check. Respond with JSON only.' },
        { role: 'user', content: 'Synthetic test. Return {"status":"ready","sum":<the sum of 2 and 3>}.' },
      ],
      jsonSchema: { name: 'smoke', schema: { type: 'object', properties: { status: { type: 'string' }, sum: { type: 'integer' } }, required: ['status', 'sum'], additionalProperties: false } },
      maxCompletionTokens: 300,
      reasoningEffort: 'low',
    });
    const parsed = JSON.parse(r.content) as { status?: string; sum?: number };
    console.log(`Response: success (finish_reason=${r.finishReason}; structured output valid=${parsed.status === 'ready' && parsed.sum === 5})`);
    console.log(`Latency: ${r.latencyMs} ms`);
    console.log(`Token usage: prompt ${r.usage.promptTokens}, completion ${r.usage.completionTokens}, total ${r.usage.totalTokens}`);
    const st = scheduler.getStatus();
    if (st.providerRemaining) console.log(`Provider-reported remaining: requests today ${st.providerRemaining.requests ?? 'n/a'}, tokens this minute ${st.providerRemaining.tokens ?? 'n/a'}`);
  } catch (e) {
    console.log(`Response: failure (${(e as Error).message})`);
    process.exit(1);
  }
}
main();
