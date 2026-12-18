import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BifrostGateway,
  bifrostGateway,
  chatModelId,
  embedText,
  embedTexts,
  embeddingModel,
  embeddingModelId,
  fallbackModelId,
  gemmaModel,
  medGemmaModel,
  normalizeBifrostBaseUrl,
} from './bifrost';

test('bifrost.ts tidak mengandung hardcoded fallback URL eksternal', () => {
  const bifrostSource = fs.readFileSync(
    path.resolve(import.meta.dirname, 'bifrost.ts'),
    'utf8'
  );

  assert.equal(bifrostSource.includes('hcm-lab.id'), false);
  assert.equal(bifrostSource.includes('api.openai.com'), false);
});

test('bifrost.ts mengekspor model chat, fallback (dari .env), dan embedding sesuai env (default nomic-embed-text)', () => {
  assert.ok(chatModelId.length > 0);
  assert.ok(embeddingModelId.length > 0);
  if (!process.env.BIFROST_EMBEDDING_MODEL) {
    assert.equal(embeddingModelId, 'ollama/nomic-embed-text');
  }
  assert.equal(medGemmaModel.modelId, chatModelId);
  if (process.env.BIFROST_FALLBACK_MODEL) {
    assert.ok(fallbackModelId.length > 0);
    assert.equal(gemmaModel?.modelId, fallbackModelId);
  } else {
    assert.equal(fallbackModelId, '');
    assert.equal(gemmaModel, undefined);
  }
  assert.equal(embeddingModel.modelId, embeddingModelId);
  assert.equal(typeof embedText, 'function');
  assert.equal(typeof embedTexts, 'function');
});

test('BifrostGateway extends MastraModelGateway dengan normalisasi URL, fail-closed auth, dan tanpa leak secret', async () => {
  assert.equal(bifrostGateway instanceof BifrostGateway, true);
  assert.equal(bifrostGateway.id, 'bifrost');

  const providers = await bifrostGateway.fetchProviders();
  assert.ok(providers['llama.cpp'].models.includes('medgemma-1.5-4b-it-q4'));
  assert.ok(providers['ollama'].models.includes('nomic-embed-text'));

  assert.equal(
    normalizeBifrostBaseUrl(' http://127.0.0.1:8080/v1/chat/completions/ '),
    'http://127.0.0.1:8080/v1'
  );
  assert.equal(
    bifrostGateway.buildUrl('bifrost/llama.cpp/medgemma-1.5-4b-it-q4', {
      BIFROST_BASE_URL: 'http://127.0.0.1:8080/v1/chat/completions',
    }),
    'http://127.0.0.1:8080/v1'
  );
  assert.equal(
    bifrostGateway.buildUrl('bifrost/llama.cpp/medgemma-1.5-4b-it-q4', {
      BIFROST_BASE_URL: '',
    }),
    undefined
  );

  const resolvedModel = bifrostGateway.resolveLanguageModel({
    providerId: 'llama.cpp',
    modelId: 'medgemma-1.5-4b-it-q4',
    apiKey: 'dummy-test-key',
  }) as any;
  assert.equal(resolvedModel.modelId, 'llama.cpp/medgemma-1.5-4b-it-q4');

  const spanMeta = bifrostGateway.serializeForSpan();
  assert.deepEqual(spanMeta, {
    id: 'bifrost',
    name: 'Bifrost Private AI Gateway',
  });
});
