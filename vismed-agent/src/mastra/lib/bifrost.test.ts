import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  bifrostChatModel,
  bifrostGateway,
  BifrostGateway,
  chatModelId,
  embeddingModel,
  embeddingModelId,
  fallbackModelId,
  gemmaModel,
  medGemmaModel,
} from './bifrost';

test('bifrost.ts tidak mengandung hardcoded fallback URL eksternal', () => {
  const bifrostSource = fs.readFileSync(
    path.resolve(import.meta.dirname, 'bifrost.ts'),
    'utf8'
  );

  assert.equal(bifrostSource.includes('hcm-lab.id'), false);
  assert.equal(bifrostSource.includes('api.openai.com'), false);
});

test('bifrost.ts mengekspor model chat, fallback, dan embedding sesuai env', () => {
  assert.ok(chatModelId.length > 0);
  assert.ok(fallbackModelId.length > 0);
  assert.ok(embeddingModelId.length > 0);
  assert.equal(medGemmaModel.modelId, chatModelId);
  assert.equal(gemmaModel.modelId, fallbackModelId);
  assert.equal(embeddingModel.modelId, embeddingModelId);
});

test('BifrostGateway memakai BIFROST_API_KEY dan meresolve model ID multi-segmen secara akurat', async () => {
  assert.equal(bifrostGateway.id, 'bifrost');
  assert.equal(bifrostChatModel.gatewayId, 'bifrost');
  assert.equal(bifrostChatModel.provider, 'llama.cpp');
  assert.equal(bifrostChatModel.modelId, 'medgemma-1.5-4b-it-q4');

  const resolvedMultiSegment = bifrostGateway.resolveLanguageModel({
    providerId: 'llama.cpp',
    modelId: 'gemma-4-12b-it-q8',
    apiKey: 'test-key',
  }) as any;
  assert.equal(resolvedMultiSegment.modelId, 'llama.cpp/gemma-4-12b-it-q8');

  const resolvedVllm = bifrostGateway.resolveLanguageModel({
    providerId: 'vllm',
    modelId: 'ornith15-35b-a3b-nvfp4-dflash',
    apiKey: 'test-key',
  }) as any;
  assert.equal(resolvedVllm.modelId, 'vllm/ornith15-35b-a3b-nvfp4-dflash');

  const resolvedFlat = bifrostGateway.resolveLanguageModel({
    providerId: 'bifrost',
    modelId: 'medgemma-flat',
    apiKey: 'test-key',
  }) as any;
  assert.equal(resolvedFlat.modelId, 'medgemma-flat');

  const gateway = new BifrostGateway();
  const originalUrl = process.env.BIFROST_BASE_URL;
  process.env.BIFROST_BASE_URL = '';
  try {
    const providers = await gateway.fetchProviders();
    assert.equal(providers.bifrost.apiKeyEnvVar, 'BIFROST_API_KEY');
    assert.ok(providers.bifrost.models.includes(chatModelId));
    assert.ok(providers.bifrost.models.includes(fallbackModelId));
  } finally {
    process.env.BIFROST_BASE_URL = originalUrl;
  }
});
