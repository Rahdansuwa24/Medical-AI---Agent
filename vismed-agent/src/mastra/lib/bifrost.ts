import 'dotenv/config';
import { createOpenAI } from '@ai-sdk/openai';
import {
  MastraModelGateway,
  ModelRouterLanguageModel,
  type GatewayLanguageModel,
  type ProviderConfig,
} from '@mastra/core/llm';

function normalizeBifrostBaseUrl(rawUrl: string): string {
  return rawUrl
    .trim()
    .replace(/\/chat\/completions\/?$/, '')
    .replace(/\/+$/, '');
}

const apiKey = (process.env.BIFROST_API_KEY || '').trim();
const baseURL = normalizeBifrostBaseUrl(process.env.BIFROST_BASE_URL || '');

export const chatModelId =
  (process.env.BIFROST_CHAT_MODEL || '').trim() || 'llama.cpp/medgemma-1.5-4b-it-q4';
export const fallbackModelId =
  (process.env.BIFROST_FALLBACK_MODEL || '').trim() || 'llama.cpp/gemma-4-12b-it-q8';
export const embeddingModelId =
  (process.env.BIFROST_EMBEDDING_MODEL || '').trim() ||
  'ollama/snowflake-arctic-embed2:latest';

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

const failClosedFetch: typeof fetch = async (input, init) => {
  const currentBase = normalizeBifrostBaseUrl(process.env.BIFROST_BASE_URL || '');
  if (!currentBase) {
    throw new Error(
      'BIFROST_BASE_URL belum dikonfigurasi di environment (.env). Permintaan LLM diblokir untuk mencegah kebocoran data.'
    );
  }
  return fetch(input, init);
};

export function createBifrostOpenAIProvider(options?: {
  baseUrlOverride?: string;
  apiKeyOverride?: string;
  extraHeaders?: Record<string, string>;
}) {
  const resolvedKey = (options?.apiKeyOverride ?? process.env.BIFROST_API_KEY ?? '').trim();
  const resolvedBase = normalizeBifrostBaseUrl(
    options?.baseUrlOverride ?? process.env.BIFROST_BASE_URL ?? ''
  );

  return createOpenAI({
    baseURL: resolvedBase || 'http://127.0.0.1:0/v1',
    apiKey: resolvedKey,
    headers: {
      'x-api-key': resolvedKey,
      ...options?.extraHeaders,
    },
    fetch: failClosedFetch,
  });
}

export const bifrostProvider = createBifrostOpenAIProvider();

function isChatCapableModelId(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (!lower) return false;
  if (lower.includes('embed')) return false;
  if (lower.includes('image')) return false;
  if (lower.startsWith('llama.cpp//models/')) return false;
  return true;
}

/**
 * Gateway kustom Mastra untuk server Bifrost agar Mastra Studio mengenali
 * BIFROST_API_KEY serta menampilkan seluruh model chat Bifrost di dropdown UI.
 */
export class BifrostGateway extends MastraModelGateway {
  readonly id = 'bifrost';
  readonly name = 'Bifrost On-Premise Gateway';

  shouldEnable(): boolean {
    return true;
  }

  handlesModel(modelId: string): boolean {
    return modelId.startsWith(`${this.id}/`);
  }

  async fetchProviders(): Promise<Record<string, ProviderConfig>> {
    const fallbackModels = Array.from(
      new Set([chatModelId, fallbackModelId].filter(Boolean))
    );
    const activeBase = normalizeBifrostBaseUrl(process.env.BIFROST_BASE_URL || '');
    const activeKey = (process.env.BIFROST_API_KEY || '').trim();

    let discoveredModels: string[] = [];

    if (activeBase) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3000);
      try {
        const res = await fetch(`${activeBase}/models`, {
          headers: {
            ...(activeKey
              ? { Authorization: `Bearer ${activeKey}`, 'x-api-key': activeKey }
              : {}),
          },
          signal: controller.signal,
        });
        if (res.ok) {
          const payload = (await res.json()) as { data?: Array<{ id?: string }> };
          discoveredModels = (payload.data || [])
            .map((m) => String(m.id || '').trim())
            .filter(isChatCapableModelId);
        }
      } catch {
        // Fallback ke daftar model dari env bila server Bifrost sedang offline
      } finally {
        clearTimeout(timeoutId);
      }
    }

    const models = Array.from(new Set([...fallbackModels, ...discoveredModels]));

    return {
      [this.id]: {
        name: this.name,
        gateway: this.id,
        apiKeyEnvVar: 'BIFROST_API_KEY',
        apiKeyHeader: 'x-api-key',
        url: activeBase || undefined,
        models,
      },
    };
  }

  buildUrl(_modelId: string, envVars: Record<string, string>): string | undefined {
    const url = normalizeBifrostBaseUrl(
      envVars.BIFROST_BASE_URL || process.env.BIFROST_BASE_URL || ''
    );
    return url || undefined;
  }

  async getApiKey(): Promise<string> {
    return (process.env.BIFROST_API_KEY || '').trim();
  }

  resolveLanguageModel({
    modelId,
    providerId,
    apiKey: resolvedKey,
    headers,
  }: {
    modelId: string;
    providerId: string;
    apiKey: string;
    headers?: Record<string, string>;
  }): GatewayLanguageModel {
    const upstreamModelId =
      providerId && providerId !== this.id ? `${providerId}/${modelId}` : modelId;

    return createBifrostOpenAIProvider({
      apiKeyOverride: resolvedKey,
      extraHeaders: headers,
    }).chat(upstreamModelId) as unknown as GatewayLanguageModel;
  }
}

export const bifrostGateway = new BifrostGateway();

// Model router untuk Agent & Mastra Studio (menampilkan provider Bifrost + dropdown model)
export const bifrostChatModel = new ModelRouterLanguageModel(
  `bifrost/${chatModelId}`,
  [bifrostGateway]
);

// Model Medis Spesialis (MedGemma) untuk eksekusi langsung di Workflow
export const medGemmaModel = bifrostProvider.chat(chatModelId) as any;

// Model Penalaran Umum (Fallback)
export const gemmaModel = bifrostProvider.chat(fallbackModelId) as any;

// Model Embedding (RAG) - Menggunakan endpoint .embedding (/v1/embeddings)
export const embeddingModel = bifrostProvider.embedding(embeddingModelId);
