import { LibSQLVector } from '@mastra/libsql';
import { embeddingModel } from '../lib/bifrost';
import { resolveStorageConfig } from '../lib/storage-paths';

export const TOOL_CATALOG_INDEX = 'tool_catalog_index';
export const MEDICAL_JOURNAL_INDEX = 'medical_journal_index';
export const DEFAULT_EMBEDDING_DIMENSION = Number(
  process.env.BIFROST_EMBEDDING_DIMENSION || 1024
);

export type EmbedderFn = (texts: string[]) => Promise<number[][]>;

const storageConfig = resolveStorageConfig();

export const vismedVector = new LibSQLVector({
  id: 'vismed-vector',
  url: storageConfig.libsqlUrl,
  authToken: process.env.TURSO_AUTH_TOKEN || undefined,
});

/**
 * Menghasilkan embedding vektor melalui Bifrost (snowflake-arctic-embed2:latest)
 * atau fungsi embedder injeksi khusus saat unit test.
 */
export async function embedTexts(
  texts: string[],
  customEmbedder?: EmbedderFn
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  if (customEmbedder) {
    return customEmbedder(texts);
  }

  const result = await embeddingModel.doEmbed({ values: texts });
  return result.embeddings;
}

/**
 * Memastikan index vektor tersedia di LibSQLVector dengan dimensi yang konsisten.
 */
export async function ensureVectorIndex(
  vectorStore: LibSQLVector,
  indexName: string,
  dimension: number = DEFAULT_EMBEDDING_DIMENSION
): Promise<void> {
  const existing = await vectorStore.listIndexes();
  if (!existing.includes(indexName)) {
    await vectorStore.createIndex({
      indexName,
      dimension,
      metric: 'cosine',
    });
  }
}
