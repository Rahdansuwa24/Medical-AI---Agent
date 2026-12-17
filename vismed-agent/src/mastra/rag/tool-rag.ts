import { createTool } from '@mastra/core/tools';
import type { LibSQLVector } from '@mastra/libsql';
import { z } from 'zod';
import {
  DEFAULT_EMBEDDING_DIMENSION,
  embedTexts,
  ensureVectorIndex,
  TOOL_CATALOG_INDEX,
  vismedVector,
  type EmbedderFn,
} from './vector-store';

export interface CuratedToolCatalogItem {
  toolId: string;
  category: 'dicom_pacs' | 'vision_ai' | 'clinical_rag';
  title: string;
  description: string;
  keywords: string[];
  exampleQueries: string[];
}

/**
 * Katalog terkurasi tool yang boleh diakses AI secara semantik (Tool-RAG).
 * Tool mutasi PACS (switch_dicom_node, switch_calling_aet, move_series) sengaja tidak diindeks.
 */
export const CURATED_TOOL_CATALOG: CuratedToolCatalogItem[] = [
  {
    toolId: 'fetch_dicom_metadata',
    category: 'dicom_pacs',
    title: 'Ambil Metadata Studi DICOM Pasien',
    description:
      'Mengambil detail metadata pemeriksaan DICOM satu studi dari Orthanc PACS berdasarkan StudyInstanceUID atau studyId: identitas pasien, usia, jenis kelamin, modalitas (DX/CR/CT/MR), bagian tubuh, deskripsi studi, dan keluhan klinis.',
    keywords: [
      'metadata',
      'studyId',
      'StudyInstanceUID',
      'identitas pasien',
      'keluhan klinis',
      'modalitas',
      'orthanc',
    ],
    exampleQueries: [
      'Ambil data DICOM pasien untuk study ID STUDY_TB_001',
      'Periksa metadata pemeriksaan studi 1.2.840.113619.2.55.3.4270889',
      'Lihat usia, jenis kelamin, dan keluhan klinis studi ini',
    ],
  },
  {
    toolId: 'search_patient_studies',
    category: 'dicom_pacs',
    title: 'Cari Daftar Studi Radiologi Pasien (dicom-mcp)',
    description:
      'Mencari riwayat atau daftar pemeriksaan radiologi pasien di server Orthanc PACS melalui dicom-mcp berdasarkan nama pasien, nomor rekam medis (patientId), modalitas foto rontgen/CT, atau tanggal pemeriksaan.',
    keywords: [
      'cari pasien',
      'riwayat studi',
      'daftar pemeriksaan',
      'query_patients',
      'query_studies',
      'nama pasien',
      'patientId',
    ],
    exampleQueries: [
      'Carikan daftar rontgen dada pasien bernama Budi',
      'Cari seluruh studi CT scan kepala pada tanggal hari ini',
      'Lihat riwayat pemeriksaan pasien dengan ID P-2026-001',
    ],
  },
  {
    toolId: 'query_study_series',
    category: 'dicom_pacs',
    title: 'Periksa Daftar Seri Citra dalam Studi DICOM (dicom-mcp)',
    description:
      'Menampilkan rincian seri pencitraan (SeriesInstanceUID, deskripsi seri, proyeksi PA/AP/Lateral, jumlah slice CT) di dalam suatu Study DICOM pada Orthanc PACS.',
    keywords: [
      'series',
      'seri citra',
      'potongan gambar',
      'slice',
      'proyeksi',
      'query_series',
    ],
    exampleQueries: [
      'Apa saja seri proyeksi gambar di dalam studi DICOM ini?',
      'Cek jumlah seri CT scan pada pemeriksaan pasien tersebut',
    ],
  },
  {
    toolId: 'extract_prior_dicom_pdf',
    category: 'dicom_pacs',
    title: 'Ekstrak Teks Laporan PDF DICOM Terdahulu (dicom-mcp)',
    description:
      'Membaca dan mengekstrak isi teks laporan hasil ekspertise radiologi lama yang tersimpan sebagai Encapsulated PDF di dalam Orthanc PACS untuk perbandingan riwayat klinis (follow-up).',
    keywords: [
      'pdf',
      'laporan lama',
      'prior report',
      'ekspertise sebelumnya',
      'riwayat bacaan',
      'extract_pdf_text_from_dicom',
    ],
    exampleQueries: [
      'Apakah ada laporan PDF pemeriksaan sebelumnya di PACS untuk pasien ini?',
      'Baca hasil ekspertise PDF terdahulu pada studi DICOM pasien',
    ],
  },
  {
    toolId: 'run_onnx_vision_inference',
    category: 'vision_ai',
    title: 'Deteksi Patologi Citra Medis dengan AI Vision ONNX',
    description:
      'Menjalankan inferensi model visi komputer ONNX (DenseNet-121 toraks, ViT CT kepala) untuk mendeteksi kelainan visual radiologis seperti infiltrat tuberkulosis (TBC), konsolidasi, efusi pleura, kardiomegali, atau perdarahan/iskemik stroke beserta skor probabilitasnya.',
    keywords: [
      'onnx',
      'vision',
      'deteksi gambar',
      'rontgen',
      'infiltrat',
      'tuberkulosis',
      'tbc',
      'stroke',
      'probabilitas',
    ],
    exampleQueries: [
      'Jalankan deteksi AI vision pada citra rontgen dada pasien ini',
      'Analisis kemungkinan TBC atau kelainan paru dari gambar studi tersebut',
      'Cek prediksi stroke pada CT scan kepala dengan model ONNX',
    ],
  },
  {
    toolId: 'search_clinical_knowledge',
    category: 'clinical_rag',
    title: 'Pencarian Jurnal Medis Internal & Referensi Klinis (RAG)',
    description:
      'Mencari literatur jurnal medis internal, protokol pemeriksaan penunjang (seperti TCM GeneXpert, trombolisis stroke), dan pedoman radiologi terverifikasi di basis data vektor untuk memvalidasi temuan dan rekomendasi klinis agar bebas halusinasi.',
    keywords: [
      'jurnal medis',
      'sop',
      'pedoman',
      'pnpk',
      'genexpert',
      'oat',
      'trombolisis',
      'referensi ilmiah',
      'validasi klinis',
    ],
    exampleQueries: [
      'Cari referensi jurnal medis internal tentang konfirmasi tuberkulosis paru',
      'Apa rekomendasi penanganan akut stroke berdasarkan literatur klinis?',
      'Validasi temuan infiltrat apeks paru dengan pedoman radiologi',
    ],
  },
];

export function buildToolEmbeddingText(item: CuratedToolCatalogItem): string {
  return [
    `Tool ID: ${item.toolId}`,
    `Nama: ${item.title}`,
    `Kategori: ${item.category}`,
    `Fungsi: ${item.description}`,
    `Kata Kunci: ${item.keywords.join(', ')}`,
    `Contoh Permintaan: ${item.exampleQueries.join(' | ')}`,
  ].join('\n');
}

export interface ToolRagOptions {
  vectorStore?: LibSQLVector;
  embedder?: EmbedderFn;
  dimension?: number;
  indexName?: string;
}

export async function indexToolCatalog(
  options: ToolRagOptions = {}
): Promise<{ indexedCount: number; indexName: string; dimension: number }> {
  const vectorStore = options.vectorStore ?? vismedVector;
  const indexName = options.indexName ?? TOOL_CATALOG_INDEX;
  const texts = CURATED_TOOL_CATALOG.map(buildToolEmbeddingText);
  const vectors = await embedTexts(texts, options.embedder);
  const dimension = vectors[0]?.length || options.dimension || DEFAULT_EMBEDDING_DIMENSION;

  await ensureVectorIndex(vectorStore, indexName, dimension);

  await vectorStore.upsert({
    indexName,
    ids: CURATED_TOOL_CATALOG.map((item) => item.toolId),
    vectors,
    metadata: CURATED_TOOL_CATALOG.map((item, idx) => ({
      toolId: item.toolId,
      category: item.category,
      title: item.title,
      description: item.description,
      keywords: item.keywords,
      text: texts[idx],
    })),
  });

  return {
    indexedCount: CURATED_TOOL_CATALOG.length,
    indexName,
    dimension,
  };
}

export interface RetrievedToolMatch {
  toolId: string;
  title: string;
  category: string;
  description: string;
  score: number;
}

export async function retrieveRelevantTools(
  query: string,
  options: ToolRagOptions & { topK?: number; minScore?: number } = {}
): Promise<RetrievedToolMatch[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }

  const vectorStore = options.vectorStore ?? vismedVector;
  const indexName = options.indexName ?? TOOL_CATALOG_INDEX;
  const topK = options.topK ?? 3;
  const minScore = options.minScore ?? 0.25;

  const existingIndexes = await vectorStore.listIndexes();
  if (!existingIndexes.includes(indexName)) {
    await indexToolCatalog(options);
  } else {
    const stats = await vectorStore.describeIndex({ indexName });
    if (stats.count === 0) {
      await indexToolCatalog(options);
    }
  }

  const [queryVector] = await embedTexts([trimmed], options.embedder);
  const results = await vectorStore.query({
    indexName,
    queryVector,
    topK: Math.min(CURATED_TOOL_CATALOG.length, Math.max(topK + 2, topK)),
  });

  const lowerQuery = trimmed.toLowerCase();

  const scored = results
    .map((res) => {
      const meta = res.metadata || {};
      const keywords: string[] = Array.isArray(meta.keywords) ? meta.keywords : [];
      const keywordHits = keywords.filter((kw) =>
        lowerQuery.includes(String(kw).toLowerCase())
      ).length;
      const boostedScore = Math.min(1, Number(res.score || 0) + keywordHits * 0.04);

      return {
        toolId: String(meta.toolId || res.id),
        title: String(meta.title || res.id),
        category: String(meta.category || 'general'),
        description: String(meta.description || ''),
        score: Number(boostedScore.toFixed(4)),
      };
    })
    .filter((item) => item.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  return scored;
}

export const discoverRelevantToolsTool = createTool({
  id: 'discover_relevant_tools',
  description:
    'Mencari tool klinis/DICOM yang paling tepat dari Vector Database (Tool-RAG) berdasarkan maksud pertanyaan dokter sebelum mengeksekusi penarikan data PACS, analisis citra ONNX, atau pencarian literatur medis.',
  inputSchema: z.object({
    intent: z
      .string()
      .trim()
      .min(3)
      .max(500)
      .describe('Deskripsi tindakan atau pertanyaan klinis yang ingin diselesaikan'),
    topK: z
      .number()
      .int()
      .min(1)
      .max(6)
      .default(3)
      .optional()
      .describe('Jumlah rekomendasi tool teratas yang diambil dari vector store'),
  }),
  outputSchema: z.object({
    success: z.boolean(),
    recommendedTools: z.array(
      z.object({
        toolId: z.string(),
        title: z.string(),
        category: z.string(),
        description: z.string(),
        score: z.number(),
      })
    ),
  }),
  execute: async ({ intent, topK }) => {
    const matches = await retrieveRelevantTools(intent, { topK: topK ?? 3 });
    return {
      success: true,
      recommendedTools: matches,
    };
  },
});
