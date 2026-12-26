import 'dotenv/config';
import { createOpenAI } from '@ai-sdk/openai';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  MastraModelGateway,
  type GatewayLanguageModel,
  type ProviderConfig,
} from '@mastra/core/llm';
import { embed, embedMany } from 'ai';

export function normalizeBifrostBaseUrl(rawUrl?: string): string {
  return (rawUrl || '')
    .trim()
    .replace(/\/chat\/completions\/?$/, '')
    .replace(/\/+$/, '');
}

const apiKey = (process.env.BIFROST_API_KEY || '').trim();
const baseURL = normalizeBifrostBaseUrl(process.env.BIFROST_BASE_URL);

export const chatModelId =
  (process.env.BIFROST_CHAT_MODEL || '').trim() || 'llama.cpp/medgemma-1.5-4b-it-q4';
export const fallbackModelId = (process.env.BIFROST_FALLBACK_MODEL || '').trim();
export const embeddingModelId =
  (process.env.BIFROST_EMBEDDING_MODEL || '').trim() || 'ollama/nomic-embed-text';

if (!baseURL) {
  console.warn(
    '[Bifrost Security Warning] BIFROST_BASE_URL tidak terdeteksi di environment (.env). Pastikan URL gateway lokal telah dikonfigurasi.'
  );
}

if (!apiKey) {
  console.warn(
    '[Bifrost Security Warning] BIFROST_API_KEY tidak terdeteksi di environment (.env). Pastikan kunci API telah dikonfigurasi.'
  );
}

function createFailClosedFetch(resolvedBaseUrl: string): typeof fetch {
  return async (input, init) => {
    if (!resolvedBaseUrl) {
      throw new Error(
        'BIFROST_BASE_URL belum dikonfigurasi di environment (.env). Permintaan LLM diblokir untuk mencegah kebocoran data.'
      );
    }
    return fetch(input, init);
  };
}

/**
 * Custom MastraModelGateway untuk private OpenAI-compatible Bifrost AI Gateway.
 * Menjamin fail-closed tanpa hardcoded URL eksternal serta header autentikasi x-api-key.
 */
export class BifrostGateway extends MastraModelGateway {
  readonly id = 'bifrost';
  readonly name = 'Bifrost Private AI Gateway';

  async fetchProviders(): Promise<Record<string, ProviderConfig>> {
    const providers: Record<string, ProviderConfig> = Object.create(null);
    const configuredModels = [...getAllowedChatModelIds(), embeddingModelId];

    for (const fullModelId of configuredModels) {
      const slashIndex = fullModelId.indexOf('/');
      const providerId = slashIndex > 0 ? fullModelId.slice(0, slashIndex) : this.id;
      const modelName = slashIndex > 0 ? fullModelId.slice(slashIndex + 1) : fullModelId;

      if (!providers[providerId]) {
        providers[providerId] = {
          name: `Bifrost ${providerId} Runtime`,
          models: [],
          apiKeyEnvVar: 'BIFROST_API_KEY',
          apiKeyHeader: 'x-api-key',
          gateway: this.id,
        };
      }

      if (!providers[providerId].models.includes(modelName)) {
        providers[providerId].models.push(modelName);
      }
    }

    return providers;
  }

  buildUrl(_modelId: string, envVars?: Record<string, string>): string | undefined {
    const candidate = normalizeBifrostBaseUrl(
      envVars?.BIFROST_BASE_URL ?? process.env.BIFROST_BASE_URL
    );
    return candidate || undefined;
  }

  async getApiKey(_modelId: string): Promise<string> {
    const currentApiKey = (process.env.BIFROST_API_KEY || '').trim();
    if (!currentApiKey) {
      throw new Error(
        'BIFROST_API_KEY belum dikonfigurasi di environment (.env).'
      );
    }
    return currentApiKey;
  }

  resolveLanguageModel({
    modelId,
    providerId,
    apiKey: resolvedApiKey,
    headers,
  }: {
    modelId: string;
    providerId: string;
    apiKey: string;
    headers?: Record<string, string>;
  }): GatewayLanguageModel {
    const resolvedBaseUrl = this.buildUrl(`${providerId}/${modelId}`) || '';
    const provider = createOpenAI({
      baseURL: resolvedBaseUrl || 'http://127.0.0.1:0/v1',
      apiKey: resolvedApiKey,
      headers: {
        'x-api-key': resolvedApiKey,
        ...headers,
      },
      fetch: createFailClosedFetch(resolvedBaseUrl),
    });

    const upstreamModelId =
      providerId && providerId !== this.id && !modelId.startsWith(`${providerId}/`)
        ? `${providerId}/${modelId}`
        : modelId;

    return provider.chat(upstreamModelId) as unknown as GatewayLanguageModel;
  }
}

export const bifrostGateway = new BifrostGateway();

export const bifrostProvider = createOpenAI({
  baseURL: baseURL || 'http://127.0.0.1:0/v1',
  apiKey,
  headers: {
    'x-api-key': apiKey,
  },
  fetch: createFailClosedFetch(baseURL),
});

// Model Medis Spesialis (MedGemma) - Menggunakan endpoint .chat (/v1/chat/completions)
export const medGemmaModel = bifrostProvider.chat(chatModelId) as any;

// Model Fallback Opsional - Sepenuhnya bergantung pada BIFROST_FALLBACK_MODEL di .env
export const gemmaModel = fallbackModelId
  ? (bifrostProvider.chat(fallbackModelId) as any)
  : undefined;

export interface AllowedChatModelOption {
  id: string;
  label: string;
  provider: string;
}

export interface AllowedChatModelsResponse {
  defaultModel: string;
  models: AllowedChatModelOption[];
}

function formatModelLabel(rawName: string): string {
  const cleaned = rawName
    .replace(/(?:-(?:it|instruct|chat|base|fp16|bf16|q[0-9]+(?:_[a-z0-9]+)?))+$/i, '')
    .replace(/-a[0-9]+b$/i, '');

  return cleaned
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => {
      if (/^medgemma$/i.test(part)) return 'MedGemma';
      if (/^[0-9]+(?:\.[0-9]+)?b$/i.test(part)) return part.toUpperCase();
      if (/^[0-9]+(?:\.[0-9]+)*$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

export function formatChatModelOption(fullModelId: string): AllowedChatModelOption {
  const slashIndex = fullModelId.indexOf('/');
  const provider = slashIndex > 0 ? fullModelId.slice(0, slashIndex) : 'bifrost';
  const rawName = slashIndex > 0 ? fullModelId.slice(slashIndex + 1) : fullModelId;

  return {
    id: fullModelId,
    label: formatModelLabel(rawName) || fullModelId,
    provider,
  };
}

export function getAllowedChatModelIds(): string[] {
  const additionalModels = (process.env.BIFROST_ALLOWED_MODELS || '')
    .split(',')
    .map(modelId => modelId.trim());
  return [...new Set([chatModelId, fallbackModelId, ...additionalModels].filter(Boolean))];
}

export function getAllowedChatModelsConfig(): AllowedChatModelsResponse {
  const models = getAllowedChatModelIds().map(formatChatModelOption);
  return {
    defaultModel: chatModelId,
    models,
  };
}

export function isAllowedChatModel(modelId: string): boolean {
  return getAllowedChatModelIds().includes(modelId);
}

export function resolveChatModel(requestedModelId?: unknown): any {
  if (requestedModelId === undefined || requestedModelId === null || requestedModelId === '') {
    return medGemmaModel;
  }

  if (typeof requestedModelId !== 'string') {
    throw new MastraError({
      id: 'VISMED_INVALID_MODEL',
      text: 'Model AI yang dipilih harus berupa string yang valid.',
      domain: ErrorDomain.MASTRA_SERVER,
      category: ErrorCategory.USER,
      details: { status: 400 },
    });
  }

  const trimmed = requestedModelId.trim();
  if (!trimmed) {
    return medGemmaModel;
  }

  if (trimmed === chatModelId) {
    return medGemmaModel;
  }

  if (fallbackModelId && trimmed === fallbackModelId && gemmaModel) {
    return gemmaModel;
  }

  if (isAllowedChatModel(trimmed)) {
    return bifrostProvider.chat(trimmed);
  }

  throw new MastraError({
    id: 'VISMED_MODEL_NOT_ALLOWED',
    text: `Model "${trimmed}" tidak termasuk dalam daftar model yang diizinkan.`,
    domain: ErrorDomain.MASTRA_SERVER,
    category: ErrorCategory.USER,
    details: { status: 400 },
  });
}

// Model Embedding (RAG) - Menggunakan endpoint .embedding (/v1/embeddings)
export const embeddingModel = bifrostProvider.embedding(embeddingModelId);

/**
 * Menghasilkan vektor embedding tunggal melalui Bifrost (/v1/embeddings).
 */
export async function embedText(text: string): Promise<number[]> {
  const { embedding } = await embed({
    model: embeddingModel,
    value: text,
  });
  return embedding;
}

/**
 * Menghasilkan vektor embedding batch melalui Bifrost (/v1/embeddings).
 */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }
  const { embeddings } = await embedMany({
    model: embeddingModel,
    values: texts,
  });
  return embeddings;
}
