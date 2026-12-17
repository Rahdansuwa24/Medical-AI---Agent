import 'dotenv/config';
import { embeddingModelId } from '../lib/bifrost';
import { resolveStorageConfig } from '../lib/storage-paths';
import { ingestClinicalCorpus } from './document-rag';
import { ingestToolCatalog } from './tool-rag';
import { DEFAULT_EMBEDDING_DIMENSION, createLocalVectorStore } from './vector-store';

async function main(): Promise<void> {
  const baseUrl = (process.env.BIFROST_BASE_URL || '').trim();
  const apiKey = (process.env.BIFROST_API_KEY || '').trim();

  if (!baseUrl || !apiKey) {
    console.error(
      '[RAG Ingest] BIFROST_BASE_URL dan BIFROST_API_KEY wajib diisi di .env sebelum menjalankan ingesti embedding.'
    );
    process.exitCode = 1;
    return;
  }

  const storageConfig = resolveStorageConfig({ testMode: false });
  const vectorStore = createLocalVectorStore(storageConfig.libsqlUrl);

  console.log(
    `[RAG Ingest] Memulai ingesti ke ${storageConfig.libsqlUrl} dengan model "${embeddingModelId}" (${DEFAULT_EMBEDDING_DIMENSION} dim)...`
  );

  try {
    const docsResult = await ingestClinicalCorpus({ vectorStore });
    const toolsResult = await ingestToolCatalog({ vectorStore });

    console.log(
      `[RAG Ingest] Selesai: index "${docsResult.indexName}" (${docsResult.dimension} dim, recreated=${docsResult.recreated}) -> ${docsResult.filesProcessed} file, ${docsResult.chunksUpserted} chunk.`
    );
    console.log(
      `[RAG Ingest] Selesai: index "${toolsResult.indexName}" (${toolsResult.dimension} dim, recreated=${toolsResult.recreated}) -> ${toolsResult.toolsUpserted} tool.`
    );
  } finally {
    await vectorStore.close();
  }
}

main().catch((err) => {
  console.error('[RAG Ingest] Gagal menjalankan ingesti:', err?.message || err);
  process.exitCode = 1;
});
