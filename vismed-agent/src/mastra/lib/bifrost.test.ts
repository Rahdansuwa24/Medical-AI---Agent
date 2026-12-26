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
  formatChatModelOption,
  gemmaModel,
  getAllowedChatModelIds,
  getAllowedChatModelsConfig,
  isAllowedChatModel,
  medGemmaModel,
  normalizeBifrostBaseUrl,
  resolveChatModel,
} from './bifrost';
import { RequestContext } from '@mastra/core/request-context';
import { agent } from '../agents/agent';
import { handleGetModels, handleValidateModelMiddleware } from '../index';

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

test('getAllowedChatModelsConfig dan resolveChatModel memvalidasi whitelist secara ketat tanpa leak secret', async () => {
  assert.deepEqual(formatChatModelOption('vllm/qwen4-35b-a3b'), {
    id: 'vllm/qwen4-35b-a3b',
    label: 'Qwen4 35B',
    provider: 'vllm',
  });
  assert.deepEqual(formatChatModelOption('llama.cpp/medgemma-1.5-4b-it-q4'), {
    id: 'llama.cpp/medgemma-1.5-4b-it-q4',
    label: 'MedGemma 1.5 4B',
    provider: 'llama.cpp',
  });

  const config = getAllowedChatModelsConfig();
  assert.equal(config.defaultModel, chatModelId);
  assert.ok(config.models.length >= 1);
  assert.equal(config.models[0].id, chatModelId);
  assert.equal('apiKey' in (config as any), false);
  assert.equal('baseURL' in (config as any), false);

  assert.equal(isAllowedChatModel(chatModelId), true);
  assert.equal(isAllowedChatModel('openai/gpt-4o'), false);

  assert.equal(resolveChatModel(undefined), medGemmaModel);
  assert.equal(resolveChatModel(''), medGemmaModel);
  assert.equal(resolveChatModel(chatModelId), medGemmaModel);
  if (fallbackModelId && gemmaModel) {
    assert.equal(resolveChatModel(fallbackModelId), gemmaModel);
  }

  assert.throws(
    () => resolveChatModel('openai/gpt-4o'),
    (err: any) => err?.details?.status === 400
  );

  const ctx = new RequestContext();
  ctx.set('modelId', chatModelId);
  const resolvedFromAgent = await agent.getModel({ requestContext: ctx });
  assert.equal((resolvedFromAgent as any).modelId, chatModelId);
});

test('BIFROST_ALLOWED_MODELS memperluas whitelist chat dan daftar model gateway', async t => {
  const previousAllowedModels = process.env.BIFROST_ALLOWED_MODELS;
  t.after(() => {
    if (previousAllowedModels === undefined) {
      delete process.env.BIFROST_ALLOWED_MODELS;
    } else {
      process.env.BIFROST_ALLOWED_MODELS = previousAllowedModels;
    }
  });

  delete process.env.BIFROST_ALLOWED_MODELS;
  const defaultIds = [...new Set([chatModelId, fallbackModelId].filter(Boolean))];
  assert.deepEqual(getAllowedChatModelIds(), defaultIds);

  const localModel = 'test-local/example-7b';
  const unprefixedModel = 'test-local-unprefixed';
  process.env.BIFROST_ALLOWED_MODELS = ` ${localModel}, , ${unprefixedModel}, ${localModel}, ${chatModelId}, `;
  const expectedIds = [...defaultIds, localModel, unprefixedModel];

  assert.deepEqual(getAllowedChatModelIds(), expectedIds);
  for (const id of expectedIds) {
    assert.equal(resolveChatModel(` ${id} `).modelId, id);
  }
  assert.throws(
    () => resolveChatModel('external/unauthorized-model'),
    (error: any) => error?.id === 'VISMED_MODEL_NOT_ALLOWED' && error?.details?.status === 400
  );

  const providers = await bifrostGateway.fetchProviders();
  assert.ok(providers['test-local'].models.includes('example-7b'));
  assert.equal(providers['test-local'].apiKeyHeader, 'x-api-key');
  assert.ok(providers.bifrost.models.includes(unprefixedModel));

  const response = handleGetModels({ json: (data, status) => Response.json(data, { status }) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    defaultModel: chatModelId,
    models: expectedIds.map(formatChatModelOption),
  });
});

test('modelsApiRoute mengembalikan daftar model dan validateModelMiddleware menolak model di luar whitelist dengan 400', async () => {
  let statusCode = 200;
  let jsonBody: any = null;
  const mockContext = (method: string, bodyObj?: unknown) => {
    const raw = new Request('http://localhost/api/agents/agent/stream', {
      method,
      headers: { 'content-type': 'application/json' },
      body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
    });
    return {
      req: {
        method,
        header: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : undefined),
        raw,
      },
      json: (data: unknown, status = 200) => {
        statusCode = status;
        jsonBody = data;
        return new Response(JSON.stringify(data), { status });
      },
    } as any;
  };

  handleGetModels(mockContext('GET'));
  assert.equal(statusCode, 200);
  assert.equal(jsonBody.defaultModel, chatModelId);
  assert.ok(Array.isArray(jsonBody.models));

  let nextCalled = false;
  await handleValidateModelMiddleware(
    mockContext('POST', { requestContext: { modelId: chatModelId } }),
    async () => {
      nextCalled = true;
    }
  );
  assert.equal(nextCalled, true);

  nextCalled = false;
  statusCode = 200;
  await handleValidateModelMiddleware(
    mockContext('POST', { requestContext: { modelId: 'external/unauthorized-model' } }),
    async () => {
      nextCalled = true;
    }
  );
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 400);
  assert.ok(typeof jsonBody?.error === 'string');
});
