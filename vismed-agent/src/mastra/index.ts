import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { DuckDBStore } from '@mastra/duckdb';
import { MastraCompositeStore } from '@mastra/core/storage';
import {
  MastraStorageExporter,
  Observability,
  SensitiveDataFilter,
} from '@mastra/observability';
import { agent } from './agents/agent';
import { bifrostGateway } from './lib/bifrost';
import { vismedVector } from './rag/vector-store';
import { radiologyWorkflow } from './workflows/radiology-workflow';
import { bifrostGateway } from './lib/bifrost';
import { resolveStorageConfig } from './lib/storage-paths';
import { createLocalVectorStore } from './rag/vector-store';

const storageConfig = resolveStorageConfig();
const vismedVector = createLocalVectorStore(storageConfig.libsqlUrl);

export const mastra = new Mastra({
  bundler: {
    externals: ['@duckdb/node-bindings'],
  },
  agents: { agent },
  workflows: { radiologyWorkflow },
  gateways: { bifrost: bifrostGateway },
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
