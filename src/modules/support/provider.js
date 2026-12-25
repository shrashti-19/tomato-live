import { env } from '../../config/env.js';

const supportedIntents = new Set(['WHERE', 'WHY', 'GENERAL']);

function localIntent(question) {
  if (/\b(why|late|delay|delayed)\b/i.test(question)) {
    return 'WHY';
  }
  if (/\b(where|location|track|status|rider|eta|arrive)\b/i.test(question)) {
    return 'WHERE';
  }
  return 'GENERAL';
}

export function createQuestionClassifier({
  providerUrl,
  model,
  apiKey,
  timeoutMs,
  fetchImpl = globalThis.fetch,
}) {
  return async function classifyQuestion(question) {
    if (!providerUrl || !model) {
      return localIntent(question);
    }

    try {
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const response = await fetchImpl(providerUrl, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: 'Classify the customer question intent. Return only a JSON object with one field, intent, whose value is WHERE, WHY, or GENERAL. Do not answer the question and do not return any other fields.',
            },
            { role: 'user', content: question },
          ],
        }),
      });

      if (!response.ok) {
        throw new Error(`AI provider returned HTTP ${response.status}`);
      }

      const payload = await response.json();
      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        throw new Error('AI provider returned an invalid classification');
      }

      const result = JSON.parse(content);
      if (!supportedIntents.has(result.intent)) {
        throw new Error('AI provider returned an unsupported classification');
      }
      return result.intent;
    } catch (error) {
      console.error('AI question classification unavailable:', error.message);
      return localIntent(question);
    }
  };
}

export const classifySupportQuestion = createQuestionClassifier({
  providerUrl: env.aiProviderUrl,
  model: env.aiModel,
  apiKey: env.aiApiKey,
  timeoutMs: env.aiTimeoutMs,
});

export { localIntent };
