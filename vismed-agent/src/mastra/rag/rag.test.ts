import test from 'node:test';
import assert from 'node:assert/strict';
import { LibSQLVector } from '@mastra/libsql';
import {
  ingestCorpusDirectory,
  ingestMarkdownDocument,
  retrieveClinicalKnowledge,
} from './document-rag';
import {
  CURATED_TOOL_CATALOG,
  indexToolCatalog,
  retrieveRelevantTools,
} from './tool-rag';
import type { EmbedderFn } from './vector-store';
import {
  callAllowedDicomMcpGatewayTool,
  isAllowedDicomMcpTool,
  searchPatientStudiesTool,
} from '../tools/dicom-mcp-tools';

/**
 * Embedder deterministik berbasis konsep klinis untuk pengujian cepat in-memory
 * tanpa memanggil jaringan eksternal.
 */
const CONCEPT_BUCKETS: string[][] = [
  ['pdf', 'prior', 'ekspertise', 'sebelumnya', 'encapsulated', 'laporan lama'],
  ['cari pasien', 'daftar pemeriksaan', 'riwayat studi', 'query_patients', 'nama pasien', 'budi'],
  ['series', 'seri citra', 'potongan', 'slice', 'proyeksi', 'query_series'],
  ['metadata', 'studyid', 'studyinstanceuid', 'usia', 'keluhan klinis'],
  ['onnx', 'vision', 'deteksi gambar', 'probabilitas', 'densenet', 'vit'],
  ['jurnal medis', 'referensi ilmiah', 'pedoman', 'validasi klinis', 'sop'],
  ['tuberkulosis', 'tbc', 'infiltrat', 'apeks', 'genexpert', 'tcm', 'oat', 'sputum'],
  ['stroke', 'ct-scan', 'hiperdens', 'hipodens', 'perdarahan', 'trombolisis', 'intrakranial'],
  ['normal', 'kostofrenikus', 'lancip', 'ctr'],
];

const syntheticEmbedder: EmbedderFn = async (texts: string[]) => {
  return texts.map((raw) => {
    const lower = raw.toLowerCase();
    const vec = new Array<number>(16).fill(0.001);
    CONCEPT_BUCKETS.forEach((terms, bucketIdx) => {
      for (const term of terms) {
        if (lower.includes(term)) {
          vec[bucketIdx] += 1;
        }
      }
    });
    const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0)) || 1;
    return vec.map((v) => v / norm);
  });
};

test('allowlist dicom-mcp memblokir tool mutasi/administratif berbahaya', async () => {
  assert.equal(isAllowedDicomMcpTool('query_studies'), true);
  assert.equal(isAllowedDicomMcpTool('extract_pdf_text_from_dicom'), true);
  assert.equal(isAllowedDicomMcpTool('switch_dicom_node'), false);
  assert.equal(isAllowedDicomMcpTool('switch_calling_aet'), false);
  assert.equal(isAllowedDicomMcpTool('move_series'), false);

  await assert.rejects(
    () => callAllowedDicomMcpGatewayTool('move_series', {}),
    /allowlist read-only/i
  );
  await assert.rejects(
    () => callAllowedDicomMcpGatewayTool('switch_dicom_node', {}),
    /allowlist read-only/i
  );
});

test('Tool-RAG mengindeks katalog tool ke LibSQLVector dan memilih tool yang tepat secara semantik', async () => {
  const memVector = new LibSQLVector({ id: 'test-tool-rag', url: ':memory:' });
  try {
    const stats = await indexToolCatalog({
      vectorStore: memVector,
      embedder: syntheticEmbedder,
      dimension: 16,
    });
    assert.equal(stats.indexedCount, CURATED_TOOL_CATALOG.length);

    const pdfMatches = await retrieveRelevantTools(
      'Baca laporan PDF pemeriksaan sebelumnya untuk pasien ini',
      { vectorStore: memVector, embedder: syntheticEmbedder, topK: 2 }
    );
    assert.equal(pdfMatches[0]?.toolId, 'extract_prior_dicom_pdf');

    const patientSearchMatches = await retrieveRelevantTools(
      'Cari pasien bernama Budi dan lihat daftar pemeriksaan rontgennya',
      { vectorStore: memVector, embedder: syntheticEmbedder, topK: 2 }
    );
    assert.equal(patientSearchMatches[0]?.toolId, 'search_patient_studies');

    const onnxMatches = await retrieveRelevantTools(
      'Jalankan deteksi gambar ONNX vision untuk menghitung probabilitas kelainan',
      { vectorStore: memVector, embedder: syntheticEmbedder, topK: 2 }
    );
    assert.equal(onnxMatches[0]?.toolId, 'run_onnx_vision_inference');
  } finally {
    await memVector.close();
  }
});

test('Document RAG (MDocument + LibSQLVector) mengindeks secara idempoten dan mengambil referensi klinis akurat', async () => {
  const memVector = new LibSQLVector({ id: 'test-doc-rag', url: ':memory:' });
  try {
    const firstRun = await ingestCorpusDirectory({
      vectorStore: memVector,
      embedder: syntheticEmbedder,
      dimension: 16,
    });
    assert.ok(firstRun.filesProcessed >= 1);
    assert.ok(firstRun.totalChunks >= 1);

    // Jalankan ulang untuk memastikan idempoten (deleteFilter mencegah duplikasi chunk)
    await ingestCorpusDirectory({
      vectorStore: memVector,
      embedder: syntheticEmbedder,
      dimension: 16,
    });
    const indexStats = await memVector.describeIndex({
      indexName: 'medical_journal_index',
    });
    assert.equal(indexStats.count, firstRun.totalChunks);

    // Tambah simulasi jurnal medis internal dan uji retrieval
    await ingestMarkdownDocument(
      {
        sourceId: 'jurnal-tb-internal-2026',
        title: 'Jurnal Internal Validasi Radiografi Toraks TB RSI',
        citation: 'Tim Radiologi RSI, 2026',
        modality: 'DX',
        conditionTag: 'TUBERCULOSIS',
        content:
          '# Validasi Diagnostik TB\nInfiltrat apikal paru memerlukan konfirmasi TCM GeneXpert sputum sebelum terapi OAT lini pertama.',
      },
      { vectorStore: memVector, embedder: syntheticEmbedder, dimension: 16 }
    );

    const tbRefs = await retrieveClinicalKnowledge(
      'Temuan infiltrat apeks paru suspek tuberkulosis memerlukan konfirmasi GeneXpert',
      { vectorStore: memVector, embedder: syntheticEmbedder, topK: 2 }
    );
    assert.ok(tbRefs.length >= 1);
    assert.match(tbRefs[0].excerpt, /GeneXpert|TCM|tuberkulosis/i);
  } finally {
    await memVector.close();
  }
});

test('searchPatientStudiesTool fallback dengan aman ke mock data saat dicom-gateway offline', async () => {
  const res = await (searchPatientStudiesTool as any).execute({
    modality: 'DX',
  });
  assert.equal(res.success, true);
  assert.equal(res.source, 'mock_data');
  assert.ok(res.studies.length >= 1);
});
