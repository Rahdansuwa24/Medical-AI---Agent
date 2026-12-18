import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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
  parseCorpusHeaderMetadata,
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

test('8 file korpus resmi lengkap tersedia dengan header metadata valid dan tanpa file ringkasan ganda', () => {
  const corpusDir = getDefaultCorpusDir();
  const expectedFiles = [
    'pnpk-tb-paru.md',
    'standar-radiologi-toraks.md',
    'pnpk-stroke-akut.md',
    'ct-chest-nodule-kanker.md',
    'pedoman-ecg-acs.md',
    'pedoman-mammografi-birads.md',
    'pedoman-usg-tirads.md',
    'pedoman-endoskopi-gi.md',
  ];

  for (const fileName of expectedFiles) {
    const filePath = path.join(corpusDir, fileName);
    assert.equal(fs.existsSync(filePath), true, `File korpus wajib ada: ${fileName}`);
    const content = fs.readFileSync(filePath, 'utf8');
    const meta = parseCorpusHeaderMetadata(content);
    assert.ok(meta.modalities.length >= 1, `Modalitas wajib ada di ${fileName}`);
    assert.ok(meta.bodyPart.length >= 2, `Area Tubuh wajib ada di ${fileName}`);
    assert.ok(meta.referenceIds.length > 0, `Referensi Resmi wajib ada di ${fileName}`);
  }

  assert.equal(
    fs.existsSync(path.join(corpusDir, 'vismed-clinical-reference.md')),
    false,
    'vismed-clinical-reference.md harus dihapus agar tidak duplikasi di topK'
  );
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

test('ingestClinicalCorpus membersihkan stale chunks saat korpus diubah atau dihapus', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vismed-rag-stale-'));
  const vectorStore = new LibSQLVector({
    id: 'test-rag-stale-cleanup',
    url: ':memory:',
  });
  t.after(async () => {
    await vectorStore.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  fs.writeFileSync(
    path.join(tempDir, 'doc-a.md'),
    '# Doc A\n**Sumber Acuan:** Uji A\n**Referensi Resmi:** TEST-A\n**Modalitas:** DX\n**Area Tubuh:** CHEST\n\n## Bagian A\nInfiltrat paru tuberkulosis GeneXpert.\n'
  );
  fs.writeFileSync(
    path.join(tempDir, 'doc-b.md'),
    '# Doc B\n**Sumber Acuan:** Uji B\n**Referensi Resmi:** TEST-B\n**Modalitas:** CT\n**Area Tubuh:** HEAD\n\n## Bagian B\nPerdarahan intraserebral hiperdens stroke.\n'
  );

  const embedder = createDeterministicEmbedder(768);
  const firstRun = await ingestClinicalCorpus({
    corpusDir: tempDir,
    vectorStore,
    embedder,
  });
  assert.equal(firstRun.filesProcessed, 2);
  const countBefore = (
    await vectorStore.describeIndex({ indexName: CLINICAL_DOCS_INDEX })
  ).count;
  assert.ok(countBefore >= 2);

  // Hapus doc-b.md lalu re-ingest -> chunk lama doc-b harus terhapus
  fs.unlinkSync(path.join(tempDir, 'doc-b.md'));
  const secondRun = await ingestClinicalCorpus({
    corpusDir: tempDir,
    vectorStore,
    embedder,
  });
  assert.equal(secondRun.filesProcessed, 1);
  const countAfter = (
    await vectorStore.describeIndex({ indexName: CLINICAL_DOCS_INDEX })
  ).count;
  assert.ok(countAfter < countBefore);

  const removedHits = await queryClinicalReferences({
    query: 'Perdarahan intraserebral hiperdens stroke',
    minScore: 0.05,
    vectorStore,
    embedder,
  });
  assert.equal(
    removedHits.references.some((r) => r.sourceFile === 'doc-b.md'),
    false
  );
});

test('ingestClinicalCorpus untuk 8 korpus dan 8 skenario retrieval lintas-modalitas bebas kebocoran', async (t) => {
  const vectorStore = new LibSQLVector({
    id: 'test-rag-8-corpus',
    url: ':memory:',
  });
  t.after(async () => {
    await vectorStore.close();
  });

  const embedder = createDeterministicEmbedder(768);
  const ingestRes = await ingestClinicalCorpus({ vectorStore, embedder });
  assert.equal(ingestRes.indexName, CLINICAL_DOCS_INDEX);
  assert.equal(ingestRes.dimension, 768);
  assert.equal(ingestRes.filesProcessed, 8);
  assert.ok(ingestRes.chunksUpserted >= 24);

  const scenarios = [
    {
      name: 'CT Chest - Kanker Paru & PE',
      query: 'CT toraks kontras staging TNM RECIST CTPA emboli paru D-dimer Wells',
      modality: 'CT',
      bodyPart: 'CHEST',
      expectedFile: 'ct-chest-nodule-kanker.md',
      forbiddenFiles: ['pedoman-usg-tirads.md', 'pnpk-stroke-akut.md'],
      mustMatch: /TNM|CTPA|1438\/2023/i,
    },
    {
      name: 'US Thyroid - ACR TI-RADS',
      query: 'nodul tiroid hipoekoik taller-than-wide TR4 TR5 FNA 1,5 cm KGB servikal',
      modality: 'US',
      bodyPart: 'THYROID',
      expectedFile: 'pedoman-usg-tirads.md',
      forbiddenFiles: ['ct-chest-nodule-kanker.md', 'pedoman-mammografi-birads.md'],
      mustMatch: /TI-RADS|FNA|TR4|TR5/i,
    },
    {
      name: 'DX Chest - TB Paru & WHO CAD',
      query: 'foto toraks infiltrat apeks kavitas paru TB TCM GeneXpert CAD OAT Kategori 1',
      modality: 'DX',
      bodyPart: 'CHEST',
      expectedFile: 'pnpk-tb-paru.md',
      forbiddenFiles: ['pnpk-stroke-akut.md', 'pedoman-ecg-acs.md'],
      mustMatch: /GeneXpert|OAT|CAD/i,
    },
    {
      name: 'ECG Heart - ESC ACS 2023',
      query: 'nyeri dada akut ST elevasi 12-lead ECG hs-cTn Primary PCI 120 menit STEMI',
      modality: 'EKG',
      bodyPart: 'HEART',
      expectedFile: 'pedoman-ecg-acs.md',
      forbiddenFiles: ['standar-radiologi-toraks.md', 'ct-chest-nodule-kanker.md'],
      mustMatch: /Primary PCI|STEMI|12-lead ECG|hs-cTn/i,
    },
    {
      name: 'DX Chest - Toraks & Pleura BTS 2023',
      query: 'pneumothorax tension efusi pleura biopsi pleura skor RAPID VATS CTR < 50%',
      modality: 'DX',
      bodyPart: 'CHEST',
      expectedFile: 'standar-radiologi-toraks.md',
      forbiddenFiles: ['pedoman-ecg-acs.md', 'pedoman-endoskopi-gi.md'],
      mustMatch: /Pneumothorax|RAPID|VATS|biopsi pleura/i,
    },
    {
      name: 'CT Head - PNPK Stroke 2026',
      query: 'hemiparesis CT kepala tanpa kontras 20 menit Alteplase Tenecteplase 4,5 jam perdarahan intraserebral',
      modality: 'CT',
      bodyPart: 'HEAD',
      expectedFile: 'pnpk-stroke-akut.md',
      forbiddenFiles: ['ct-chest-nodule-kanker.md', 'pnpk-tb-paru.md'],
      mustMatch: /Alteplase|Tenecteplase|KONTRAINDIKASI MUTLAK|20 menit/i,
    },
    {
      name: 'MG Breast - PNPK Kanker Payudara BI-RADS',
      query: 'mamografi CC MLO massa stelata mikrokalsifikasi Egan BI-RADS 4 biopsi patologi',
      modality: 'MG',
      bodyPart: 'BREAST',
      expectedFile: 'pedoman-mammografi-birads.md',
      forbiddenFiles: ['pnpk-stroke-akut.md', 'pedoman-usg-tirads.md'],
      mustMatch: /BI-RADS|Egan|biopsi/i,
    },
    {
      name: 'ES Colon - ESGE Polipektomi 2024',
      query: 'polip sesil kolon 7 mm Cold Snare Polypectomy cold biopsy forceps EMR 20 mm',
      modality: 'ES',
      bodyPart: 'COLON',
      expectedFile: 'pedoman-endoskopi-gi.md',
      forbiddenFiles: ['ct-chest-nodule-kanker.md', 'pedoman-ecg-acs.md'],
      mustMatch: /Cold Snare|EMR|biopsy forceps/i,
    },
  ];

  for (const s of scenarios) {
    const res = await queryClinicalReferences({
      query: s.query,
      modality: s.modality,
      bodyPart: s.bodyPart,
      topK: 3,
      minScore: 0.05,
      vectorStore,
      embedder,
    });

    assert.ok(res.references.length > 0, `Harus ada hasil untuk skenario: ${s.name}`);
    assert.ok(
      res.references.some((r) => r.sourceFile === s.expectedFile),
      `Skenario "${s.name}" harus mengambil ${s.expectedFile}, dapat: ${res.references.map((r) => r.sourceFile).join(', ')}`
    );
    for (const forbidden of s.forbiddenFiles) {
      assert.equal(
        res.references.some((r) => r.sourceFile === forbidden),
        false,
        `Skenario "${s.name}" dilarang bocor ke ${forbidden}`
      );
    }
    assert.ok(
      res.references.some((r) => s.mustMatch.test(r.excerpt)),
      `Skenario "${s.name}" harus memuat konten kritis ${s.mustMatch}`
    );
  }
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
