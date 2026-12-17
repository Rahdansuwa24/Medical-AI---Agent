import { ingestCorpusDirectory } from './document-rag';
import { indexToolCatalog } from './tool-rag';
import { vismedVector } from './vector-store';

async function main() {
  console.log('[VisMed RAG] Mengindeks katalog Tool-RAG ke LibSQLVector...');
  const toolStats = await indexToolCatalog();
  console.log(
    `[VisMed RAG] Tool-RAG selesai: ${toolStats.indexedCount} tool terindeks (${toolStats.indexName}, dim=${toolStats.dimension}).`
  );

  console.log('[VisMed RAG] Mengindeks korpus dokumen klinis di src/mastra/rag/corpus/...');
  const docStats = await ingestCorpusDirectory();
  console.log(
    `[VisMed RAG] Korpus klinis selesai: ${docStats.filesProcessed} file, ${docStats.totalChunks} chunk terindeks.`
  );

  await vismedVector.close();
}

main().catch((err) => {
  console.error('[VisMed RAG] Gagal menjalankan ingesti:', err);
  process.exit(1);
});
