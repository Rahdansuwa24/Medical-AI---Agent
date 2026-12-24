import type { LibSQLVector } from '@mastra/libsql';
import { embedTexts } from '../lib/bifrost';
import type { EmbedTextsFn } from './document-rag';
import {
  DEFAULT_EMBEDDING_DIMENSION,
  TOOL_CATALOG_INDEX,
  createLocalVectorStore,
  ensureVectorIndex,
} from './vector-store';

export interface VismedToolCatalogEntry {
  id: string;
  category: 'pacs_metadata' | 'vision_ai' | 'clinical_rag' | 'interaction';
  accessMode: 'read_only' | 'interactive';
  description: string;
  whenToUse: string;
}

export const VISMED_TOOL_CATALOG: readonly VismedToolCatalogEntry[] = [
  {
    id: 'fetch_dicom_metadata',
    category: 'pacs_metadata',
    accessMode: 'read_only',
    description:
      'Mengambil metadata pasien, usia, modalitas (DX/CT), dan keluhan klinis untuk suatu studyId dari dicom-gateway atau mock tervalidasi.',
    whenToUse:
      'Gunakan pada awal analisis pemeriksaan pasien berdasarkan StudyInstanceUID atau studyId.',
  },
  {
    id: 'run_onnx_vision_inference',
    category: 'vision_ai',
    accessMode: 'read_only',
    description:
      'Menjalankan inferensi AI Vision ONNX melalui dicom-gateway /api/decode-dicom/onnx-analyze untuk skrining TB paru, stroke otak CT, dan toraks.',
    whenToUse:
      'Gunakan untuk mendapatkan prediksi patologi dan probabilitas temuan visual dari citra DICOM.',
  },
  {
    id: 'search_clinical_reference',
    category: 'clinical_rag',
    accessMode: 'read_only',
    description:
      'Mencari panduan klinis resmi lokal (PNPK TB Kemenkes, Stroke PERDOSNI, PDSRI) di LibSQLVector.',
    whenToUse:
      'Gunakan sebelum menyusun rekomendasi lanjutan seperti TCM GeneXpert, OAT, atau kontraindikasi trombolisis.',
  },
  {
    id: 'search_patient_studies',
    category: 'pacs_metadata',
    accessMode: 'read_only',
    description:
      'Mencari daftar studi pemeriksaan pasien di PACS secara read-only melalui dicom-gateway /dicom-mcp/studies.',
    whenToUse:
      'Gunakan saat dokter ingin mencari pemeriksaan terdahulu pasien berdasarkan patientId, tanggal, atau modalitas.',
  },
  {
    id: 'query_study_series',
    category: 'pacs_metadata',
    accessMode: 'read_only',
    description:
      'Mengambil daftar seri (series) dalam suatu studi DICOM via tool terkurasi query_series.',
    whenToUse:
      'Gunakan saat perlu memeriksa jumlah atau deskripsi series dalam sebuah studyId.',
  },
  {
    id: 'extract_prior_dicom_pdf',
    category: 'pacs_metadata',
    accessMode: 'read_only',
    description:
      'Mengekstrak teks laporan PDF terdahulu yang terenkapsulasi di objek DICOM (extract_pdf_text_from_dicom).',
    whenToUse:
      'Gunakan jika studi memiliki laporan PDF prior di PACS untuk pembandingan klinis.',
  },
];

export interface IngestToolCatalogOptions {
  vectorStore?: LibSQLVector;
  embedder?: EmbedTextsFn;
  dimension?: number;
}

export interface IngestToolCatalogResult {
  indexName: string;
  dimension: number;
  recreated: boolean;
  toolsUpserted: number;
}

export interface QueryToolCatalogOptions {
  query: string;
  topK?: number;
  minScore?: number;
  vectorStore?: LibSQLVector;
  embedder?: EmbedTextsFn;
}

export interface ToolCatalogHit {
  id: string;
  category: string;
  accessMode: string;
  description: string;
  score: number;
}

/**
 * Mengindeks katalog tool read-only VisMed ke index LibSQLVector berdimensi 768.
 */
export async function ingestToolCatalog(
  options: IngestToolCatalogOptions = {}
): Promise<IngestToolCatalogResult> {
  const dimension = options.dimension ?? DEFAULT_EMBEDDING_DIMENSION;
  const embedder = options.embedder || embedTexts;
  const ownsVectorStore = !options.vectorStore;
  const vectorStore = options.vectorStore || createLocalVectorStore();

  try {
    const indexState = await ensureVectorIndex(vectorStore, {
      indexName: TOOL_CATALOG_INDEX,
      dimension,
      metric: 'cosine',
    });

    const texts = VISMED_TOOL_CATALOG.map(
      (tool) =>
        `Tool ${tool.id} (${tool.category}, ${tool.accessMode}): ${tool.description} ${tool.whenToUse}`
    );
    const vectors = await embedder(texts);

    await vectorStore.upsert({
      indexName: TOOL_CATALOG_INDEX,
      ids: VISMED_TOOL_CATALOG.map((t) => `tool_${t.id}`),
      vectors,
      metadata: VISMED_TOOL_CATALOG.map((t, index) => ({
        toolId: t.id,
        category: t.category,
        accessMode: t.accessMode,
        description: t.description,
        whenToUse: t.whenToUse,
        text: texts[index],
      })),
    });

    return {
      indexName: TOOL_CATALOG_INDEX,
      dimension: indexState.dimension,
      recreated: indexState.recreated,
      toolsUpserted: VISMED_TOOL_CATALOG.length,
    };
  } finally {
    if (ownsVectorStore) {
      await vectorStore.close();
    }
  }
}

/**
 * Mencari tool read-only paling relevan dari katalog vektor VisMed.
 */
export async function queryToolCatalog(
  options: QueryToolCatalogOptions
): Promise<ToolCatalogHit[]> {
  const query = options.query.trim();
  if (!query) {
    return [];
  }

  const topK = options.topK ?? 3;
  const minScore = options.minScore ?? 0.25;
  const embedder = options.embedder || embedTexts;
  const ownsVectorStore = !options.vectorStore;
  const vectorStore = options.vectorStore || createLocalVectorStore();

  try {
    const indexes = await vectorStore.listIndexes();
    if (!indexes.includes(TOOL_CATALOG_INDEX)) {
      return [];
    }

    const [queryVector] = await embedder([query]);
    if (!queryVector) {
      return [];
    }

    const hits = await vectorStore.query({
      indexName: TOOL_CATALOG_INDEX,
      queryVector,
      topK,
      minScore,
    });

    return hits.map((hit) => ({
      id: String(hit.metadata?.toolId || hit.id.replace(/^tool_/, '')),
      category: String(hit.metadata?.category || 'unknown'),
      accessMode: String(hit.metadata?.accessMode || 'read_only'),
      description: String(hit.metadata?.description || ''),
      score: Number(hit.score.toFixed(4)),
    }));
  } finally {
    if (ownsVectorStore) {
      await vectorStore.close();
    }
  }
}
