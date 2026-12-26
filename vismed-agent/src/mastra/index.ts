import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { DuckDBStore } from '@mastra/duckdb';
import { MastraCompositeStore } from '@mastra/core/storage';
import {
  MastraStorageExporter,
  Observability,
  SensitiveDataFilter,
} from '@mastra/observability';
import { registerApiRoute } from '@mastra/core/server';
import type { Middleware } from '@mastra/core/server';
import { agent } from './agents/agent';
import { radiologyWorkflow } from './workflows/radiology-workflow';
import {
  bifrostGateway,
  getAllowedChatModelsConfig,
  isAllowedChatModel,
} from './lib/bifrost';
import { resolveStorageConfig } from './lib/storage-paths';
import { createLocalVectorStore } from './rag/vector-store';

const storageConfig = resolveStorageConfig();
const vismedVector = createLocalVectorStore(storageConfig.libsqlUrl);

export function handleGetModels(c: { json: (data: unknown, status?: number) => Response }) {
  return c.json(getAllowedChatModelsConfig());
}

export const modelsApiRoute = registerApiRoute('/custom/models', {
  method: 'GET',
  requiresAuth: false,
  handler: c => handleGetModels(c),
});

export async function handleValidateModelMiddleware(
  c: {
    req: {
      method: string;
      header: (name: string) => string | undefined;
      raw: Request;
    };
    json: (data: unknown, status?: number) => Response;
  },
  next: () => Promise<void>
) {
  if (c.req.method === 'POST') {
    const contentType = c.req.header('content-type') || '';
    if (contentType.includes('application/json')) {
      try {
        const body = (await c.req.raw.clone().json()) as {
          requestContext?: Record<string, unknown>;
          model?: unknown;
        };
        const requestedModel =
          body?.requestContext?.modelId ?? body?.requestContext?.model ?? body?.model;
        if (requestedModel !== undefined && requestedModel !== null && requestedModel !== '') {
          if (typeof requestedModel !== 'string' || !isAllowedChatModel(requestedModel.trim())) {
            return c.json(
              { error: 'Model AI yang dipilih tidak tersedia atau tidak diizinkan.' },
              400
            );
          }
        }
      } catch {
        // Biarkan Mastra menangani payload JSON yang tidak valid.
      }
    }
  }
  return next();
}

export const validateModelMiddleware: Middleware = {
  path: '/api/agents/*',
  handler: (c, next) => handleValidateModelMiddleware(c, next),
};

export const mastra = new Mastra({
  bundler: {
    externals: ['@duckdb/node-bindings'],
  },
  agents: { agent },
  workflows: { radiologyWorkflow },
  gateways: { bifrost: bifrostGateway },
  server: {
    apiRoutes: [modelsApiRoute],
    middleware: [validateModelMiddleware],
  },
  vectors: { vismedVector },
  storage: new MastraCompositeStore({
    id: 'composite-storage',
    default: new LibSQLStore({
      id: 'mastra-storage',
      url: storageConfig.libsqlUrl,
      authToken: process.env.TURSO_AUTH_TOKEN || undefined,
    }),
    domains: {
      observability: await new DuckDBStore({
        path: storageConfig.duckdbPath,
        memoryLimit: '256MB',
        threads: 1,
      }).getStore('observability'),
    },
  }),
  observability: new Observability({
    configs: {
      default: {
        serviceName: 'mastra',
        exporters: [new MastraStorageExporter()],
        spanOutputProcessors: [new SensitiveDataFilter()],
      },
    },
  }),
});
