import { LibSQLVector } from '@mastra/libsql';
import { resolveStorageConfig } from '../lib/storage-paths';

export const DEFAULT_EMBEDDING_DIMENSION = 768;
export const CLINICAL_DOCS_INDEX = 'clinical_sop_docs';
export const TOOL_CATALOG_INDEX = 'vismed_tool_catalog';

export interface EnsureVectorIndexOptions {
  indexName: string;
  dimension?: number;
  metric?: 'cosine' | 'euclidean' | 'dotproduct';
}

export interface EnsureVectorIndexResult {
  indexName: string;
  dimension: number;
  recreated: boolean;
}

/**
 * Membuat instance LibSQLVector lokal terpusat di mastra.db (atau :memory: pada mode test).
 */
export function createLocalVectorStore(url?: string): LibSQLVector {
  const storageConfig = resolveStorageConfig();
  return new LibSQLVector({
    id: 'vismed-rag-vector',
    url: url || storageConfig.libsqlUrl,
    authToken: process.env.TURSO_AUTH_TOKEN || undefined,
  });
}

/**
 * Memastikan index vektor tersedia dengan dimensi yang sesuai (default 768 untuk nomic-embed-text).
 * Jika index sudah ada tetapi dimensinya tidak cocok (misal sisa 1024 dim), index otomatis dibuat ulang.
 */
export async function ensureVectorIndex(
  vectorStore: LibSQLVector,
  {
    indexName,
    dimension = DEFAULT_EMBEDDING_DIMENSION,
    metric = 'cosine',
  }: EnsureVectorIndexOptions
): Promise<EnsureVectorIndexResult> {
  const existingIndexes = await vectorStore.listIndexes();

  if (existingIndexes.includes(indexName)) {
    const stats = await vectorStore.describeIndex({ indexName });
    if (stats.dimension === dimension) {
      return {
        indexName,
        dimension,
        recreated: false,
      };
    }

    await vectorStore.deleteIndex({ indexName });
    await vectorStore.createIndex({ indexName, dimension, metric });
    return {
      indexName,
      dimension,
      recreated: true,
    };
  }

  await vectorStore.createIndex({ indexName, dimension, metric });
  return {
    indexName,
    dimension,
    recreated: false,
  };
}
