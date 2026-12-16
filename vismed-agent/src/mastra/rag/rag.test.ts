import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LibSQLVector } from '@mastra/libsql';
import {
  CLINICAL_DOCS_INDEX,
  DEFAULT_EMBEDDING_DIMENSION,
  TOOL_CATALOG_INDEX,
  ensureVectorIndex,
} from './vector-store';
import {
  createClinicalVectorQueryTool,
  getDefaultCorpusDir,
  ingestClinicalCorpus,
  queryClinicalReferences,
} from './document-rag';
import { ingestToolCatalog, queryToolCatalog } from './tool-rag';

/**
 * Deterministic local 768-dimension bag-of-words hashed embedder for offline unit tests.
 */
function createDeterministicEmbedder(dimension = DEFAULT_EMBEDDING_DIMENSION) {
  return async (texts: string[]): Promise<number[][]> => {
    return texts.map((text) => {
      const vec = new Array<number>(dimension).fill(0);
      const tokens = text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 2);

      for (const token of tokens) {
        let hash = 2166136261;
        for (let i = 0; i < token.length; i++) {
          hash ^= token.charCodeAt(i);
          hash = Math.imul(hash, 16777619);
        }
        const bucket = Math.abs(hash) % dimension;
        vec[bucket] += 1;
      }

      const norm = Math.sqrt(vec.reduce((sum, val) => sum + val * val, 0));
      if (norm === 0) {
        vec[0] = 1;
        return vec;
      }
      return vec.map((val) => val / norm);
    });
  };
}

/**
 * Mock AI SDK v4 embedding model untuk menguji createVectorQueryTool secara lokal tanpa Bifrost.
 */
function createMockAiSdkEmbeddingModel(embedder: (texts: string[]) => Promise<number[][]>) {
  return {
    specificationVersion: 'v4' as const,
    provider: 'mock-bifrost',
    modelId: 'ollama/nomic-embed-text',
    maxEmbeddingsPerCall: 100,
    supportsParallelCalls: false,
    async doEmbed({ values }: { values: string[] }) {
      const embeddings = await embedder(values);
      return {
        embeddings,
        warnings: [],
      };
    },
  };
}

test('DEFAULT_EMBEDDING_DIMENSION disinkronkan ke 768 untuk ollama/nomic-embed-text', () => {
  assert.equal(DEFAULT_EMBEDDING_DIMENSION, 768);
});

test('korpus PNPK Kemenkes lengkap tersedia dan memuat kata kunci klinis wajib', () => {
  const corpusDir = getDefaultCorpusDir();
  const requiredFiles = [
    'pnpk-tb-paru.md',
    'pnpk-stroke-akut.md',
    'standar-radiologi-toraks.md',
    'vismed-clinical-reference.md',
  ];

  for (const fileName of requiredFiles) {
    const filePath = path.join(corpusDir, fileName);
    assert.equal(fs.existsSync(filePath), true, `File korpus wajib ada: ${fileName}`);
  }

  const tbContent = fs.readFileSync(path.join(corpusDir, 'pnpk-tb-paru.md'), 'utf8');
  assert.match(tbContent, /GeneXpert/);
  assert.match(tbContent, /OAT/);

  const strokeContent = fs.readFileSync(path.join(corpusDir, 'pnpk-stroke-akut.md'), 'utf8');
  assert.match(strokeContent, /Alteplase/);
  assert.match(strokeContent, /Kontraindikasi/i);

  const thoraxContent = fs.readFileSync(path.join(corpusDir, 'standar-radiologi-toraks.md'), 'utf8');
  assert.match(thoraxContent, /Pneumothorax/);
  assert.match(thoraxContent, /CTR < 50%/);
});

test('ensureVectorIndex otomatis membuat ulang index jika dimensi lama tidak cocok (1024 -> 768)', async (t) => {
  const vectorStore = new LibSQLVector({
    id: 'test-rag-recreate',
    url: ':memory:',
  });
  t.after(async () => {
    await vectorStore.close();
  });

  await vectorStore.createIndex({
    indexName: CLINICAL_DOCS_INDEX,
    dimension: 1024,
    metric: 'cosine',
  });

  const beforeStats = await vectorStore.describeIndex({
    indexName: CLINICAL_DOCS_INDEX,
  });
  assert.equal(beforeStats.dimension, 1024);

  const ensureResult = await ensureVectorIndex(vectorStore, {
    indexName: CLINICAL_DOCS_INDEX,
    dimension: DEFAULT_EMBEDDING_DIMENSION,
  });
  assert.equal(ensureResult.recreated, true);
  assert.equal(ensureResult.dimension, 768);

  const afterStats = await vectorStore.describeIndex({
    indexName: CLINICAL_DOCS_INDEX,
  });
  assert.equal(afterStats.dimension, 768);

  const secondResult = await ensureVectorIndex(vectorStore, {
    indexName: CLINICAL_DOCS_INDEX,
    dimension: DEFAULT_EMBEDDING_DIMENSION,
  });
  assert.equal(secondResult.recreated, false);
});

test('ingestClinicalCorpus bersifat idempoten untuk 4 korpus dan queryClinicalReferences menemukan SOP TB, Stroke, & Toraks', async (t) => {
  const vectorStore = new LibSQLVector({
    id: 'test-rag-docs',
    url: ':memory:',
  });
  t.after(async () => {
    await vectorStore.close();
  });

  const embedder = createDeterministicEmbedder(768);

  const firstRun = await ingestClinicalCorpus({ vectorStore, embedder });
  assert.equal(firstRun.indexName, CLINICAL_DOCS_INDEX);
  assert.equal(firstRun.dimension, 768);
  assert.equal(firstRun.filesProcessed, 4);
  assert.ok(firstRun.chunksUpserted >= 10);

  const countAfterFirst = (
    await vectorStore.describeIndex({ indexName: CLINICAL_DOCS_INDEX })
  ).count;

  const secondRun = await ingestClinicalCorpus({ vectorStore, embedder });
  const countAfterSecond = (
    await vectorStore.describeIndex({ indexName: CLINICAL_DOCS_INDEX })
  ).count;
  assert.equal(secondRun.chunksUpserted, firstRun.chunksUpserted);
  assert.equal(countAfterSecond, countAfterFirst);

  const tbHits = await queryClinicalReferences({
    query: 'infiltrat apeks kavitas paru curiga TB konfirmasi TCM GeneXpert OAT Kategori 1',
    topK: 4,
    minScore: 0.1,
    vectorStore,
    embedder,
  });
  assert.ok(tbHits.references.length > 0);
  assert.ok(
    tbHits.references.some(
      (r) => r.excerpt.includes('GeneXpert') || r.excerpt.includes('OAT')
    )
  );

  const strokeHits = await queryClinicalReferences({
    query: 'stroke hemoragik perdarahan intraserebral trombolisis alteplase kontraindikasi',
    topK: 4,
    minScore: 0.1,
    vectorStore,
    embedder,
  });
  assert.ok(strokeHits.references.length > 0);
  assert.ok(
    strokeHits.references.some(
      (r) =>
        r.excerpt.includes('Alteplase') ||
        r.excerpt.includes('KONTRAINDIKASI') ||
        r.excerpt.includes('perdarahan intraserebral')
    )
  );

  const thoraxHits = await queryClinicalReferences({
    query: 'Pneumothorax sinus kostofrenikus lancip CTR kurang dari 50%',
    topK: 4,
    minScore: 0.1,
    vectorStore,
    embedder,
  });
  assert.ok(thoraxHits.references.length > 0);
  assert.ok(
    thoraxHits.references.some(
      (r) =>
        r.excerpt.includes('Pneumothorax') || r.excerpt.includes('CTR < 50%')
    )
  );
});

test('createClinicalVectorQueryTool (@mastra/rag) mengeksekusi query lokal ke LibSQLVector', async (t) => {
  const vectorStore = new LibSQLVector({
    id: 'test-rag-vector-query-tool',
    url: ':memory:',
  });
  t.after(async () => {
    await vectorStore.close();
  });

  const embedder = createDeterministicEmbedder(768);
  await ingestClinicalCorpus({ vectorStore, embedder });

  const vectorTool = createClinicalVectorQueryTool({
    vectorStore,
    model: createMockAiSdkEmbeddingModel(embedder) as any,
  });

  const result = await (vectorTool as any).execute(
    {
      queryText: 'TCM GeneXpert OAT Tuberkulosis',
      topK: 3,
    },
    {}
  );

  assert.ok(Array.isArray(result.relevantContext));
  assert.ok(Array.isArray(result.sources));
  assert.ok(result.sources.length > 0);
});

test('ingestToolCatalog dan queryToolCatalog mengindeks tool read-only di dimensi 768', async (t) => {
  const vectorStore = new LibSQLVector({
    id: 'test-rag-tools',
    url: ':memory:',
  });
  t.after(async () => {
    await vectorStore.close();
  });

  const embedder = createDeterministicEmbedder(768);

  const result = await ingestToolCatalog({ vectorStore, embedder });
  assert.equal(result.indexName, TOOL_CATALOG_INDEX);
  assert.equal(result.dimension, 768);
  assert.equal(result.toolsUpserted, 6);

  const hits = await queryToolCatalog({
    query: 'ekstrak laporan PDF terdahulu prior DICOM PACS',
    topK: 3,
    minScore: 0.1,
    vectorStore,
    embedder,
  });
  assert.ok(hits.length > 0);
  assert.ok(hits.some((h) => h.id === 'extract_prior_dicom_pdf'));
});
