import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTool } from '@mastra/core/tools';
import type { MastraEmbeddingModel } from '@mastra/core/vector';
import type { LibSQLVector } from '@mastra/libsql';
import { MDocument, createVectorQueryTool } from '@mastra/rag';
import { z } from 'zod';
import { embedTexts, embeddingModel } from '../lib/bifrost';
import { findProjectRoot } from '../lib/storage-paths';
import {
  CLINICAL_DOCS_INDEX,
  DEFAULT_EMBEDDING_DIMENSION,
  createLocalVectorStore,
  ensureVectorIndex,
} from './vector-store';

export type EmbedTextsFn = (texts: string[]) => Promise<number[][]>;

export interface ClinicalReferenceHit {
  id: string;
  sourceFile: string;
  section: string;
  excerpt: string;
  score: number;
  modality?: string;
  bodyPart?: string;
  referenceIds?: string;
}

export interface IngestClinicalCorpusOptions {
  vectorStore?: LibSQLVector;
  embedder?: EmbedTextsFn;
  corpusDir?: string;
  dimension?: number;
}

export interface IngestClinicalCorpusResult {
  indexName: string;
  dimension: number;
  recreated: boolean;
  filesProcessed: number;
  chunksUpserted: number;
}

export interface QueryClinicalReferencesOptions {
  query: string;
  topK?: number;
  minScore?: number;
  modality?: string;
  bodyPart?: string;
  vectorStore?: LibSQLVector;
  embedder?: EmbedTextsFn;
}

export interface QueryClinicalReferencesResult {
  references: ClinicalReferenceHit[];
  fallbackNotice?: string;
}

export interface CorpusHeaderMetadata {
  sourceTitle: string;
  referenceIds: string;
  modalities: string[];
  primaryModality: string;
  bodyPart: string;
}

export function getDefaultCorpusDir(): string {
  return path.join(findProjectRoot(), 'src', 'mastra', 'rag', 'corpus');
}

function normalizeModalityToken(raw?: string): string {
  const token = String(raw || '').trim().toUpperCase();
  if (token === 'EKG') return 'ECG';
  return token;
}

function normalizeBodyPartToken(raw?: string): string {
  const token = String(raw || '').trim().toUpperCase();
  if (token === 'UNSPECIFIED' || token === 'UNKNOWN') return '';
  return token;
}

/**
 * Mengekstrak metadata header terstruktur (**Sumber Acuan:**, **Referensi Resmi:**, **Modalitas:**, **Area Tubuh:**)
 * dari dokumen korpus Markdown agar chunk dapat difilter deterministik per modalitas.
 */
export function parseCorpusHeaderMetadata(
  rawMarkdown: string,
  fallbackTitle = 'Referensi Klinis VisMed'
): CorpusHeaderMetadata {
  const extractField = (label: string): string => {
    const regex = new RegExp(`^\\*\\*${label}:\\*\\*\\s*(.+)$`, 'im');
    const match = rawMarkdown.match(regex);
    return match?.[1]?.trim() || '';
  };

  const titleMatch = rawMarkdown.match(/^#\s+(.+)$/m);
  const sourceTitle = extractField('Sumber Acuan') || titleMatch?.[1]?.trim() || fallbackTitle;
  const referenceIds = extractField('Referensi Resmi');
  const rawModalities = extractField('Modalitas');
  const rawBodyPart = extractField('Area Tubuh');

  const modalities = Array.from(
    new Set(
      rawModalities
        .split(/[,/|]+/)
        .map((m) => normalizeModalityToken(m))
        .filter(Boolean)
    )
  );

  return {
    sourceTitle,
    referenceIds,
    modalities,
    primaryModality: modalities[0] || '',
    bodyPart: normalizeBodyPartToken(rawBodyPart),
  };
}

function inferMarkdownSection(chunkText: string, fallbackHeading: string): string {
  const lines = chunkText.split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^#{1,4}\s+(.+)$/);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return fallbackHeading;
}

function buildChunkId(sourceFile: string, chunkIndex: number, text: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${sourceFile}::${chunkIndex}::${text}`)
    .digest('hex')
    .slice(0, 24);
  return `doc_${digest}`;
}

/**
 * Membaca seluruh file Markdown korpus klinis (kecuali README.md), membersihkan stale chunks,
 * melakukan chunking via MDocument (maxSize 650, overlap 100), dan menyimpan ke LibSQLVector 768-dim.
 */
export async function ingestClinicalCorpus(
  options: IngestClinicalCorpusOptions = {}
): Promise<IngestClinicalCorpusResult> {
  const corpusDir = options.corpusDir || getDefaultCorpusDir();
  const dimension = options.dimension ?? DEFAULT_EMBEDDING_DIMENSION;
  const embedder = options.embedder || embedTexts;
  const ownsVectorStore = !options.vectorStore;
  const vectorStore = options.vectorStore || createLocalVectorStore();

  try {
    const indexState = await ensureVectorIndex(vectorStore, {
      indexName: CLINICAL_DOCS_INDEX,
      dimension,
      metric: 'cosine',
    });

    if (!indexState.recreated) {
      await vectorStore.truncateIndex({ indexName: CLINICAL_DOCS_INDEX });
    }

    const entries = fs.existsSync(corpusDir)
      ? fs
          .readdirSync(corpusDir, { withFileTypes: true })
          .filter(
            (entry) =>
              entry.isFile() &&
              entry.name.toLowerCase().endsWith('.md') &&
              entry.name.toLowerCase() !== 'readme.md'
          )
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];

    const allIds: string[] = [];
    const allTexts: string[] = [];
    const allMetadata: Record<string, any>[] = [];

    for (const entry of entries) {
      const filePath = path.join(corpusDir, entry.name);
      const rawMarkdown = fs.readFileSync(filePath, 'utf8').trim();
      if (!rawMarkdown) {
        continue;
      }

      const headerMeta = parseCorpusHeaderMetadata(
        rawMarkdown,
        entry.name.replace(/\.md$/i, '')
      );

      const doc = MDocument.fromMarkdown(rawMarkdown, {
        sourceFile: entry.name,
      });

      const chunks = await doc.chunk({
        strategy: 'markdown',
        maxSize: 650,
        overlap: 100,
      });

      let lastHeading = entry.name.replace(/\.md$/i, '');

      chunks.forEach((chunk, index) => {
        const text = (chunk.text || '').trim();
        if (!text) {
          return;
        }
        const section = inferMarkdownSection(text, lastHeading);
        lastHeading = section;

        const id = buildChunkId(entry.name, index, text);
        allIds.push(id);
        allTexts.push(text);
        allMetadata.push({
          ...chunk.metadata,
          sourceFile: entry.name,
          section,
          chunkIndex: index,
          modality: headerMeta.primaryModality,
          modalities: headerMeta.modalities,
          bodyPart: headerMeta.bodyPart,
          sourceTitle: headerMeta.sourceTitle,
          referenceIds: headerMeta.referenceIds,
          text,
        });
      });
    }

    if (allTexts.length > 0) {
      const vectors = await embedder(allTexts);
      await vectorStore.upsert({
        indexName: CLINICAL_DOCS_INDEX,
        ids: allIds,
        vectors,
        metadata: allMetadata,
      });
    }

    return {
      indexName: CLINICAL_DOCS_INDEX,
      dimension: indexState.dimension,
      recreated: indexState.recreated,
      filesProcessed: entries.length,
      chunksUpserted: allTexts.length,
    };
  } finally {
    if (ownsVectorStore) {
      await vectorStore.close();
    }
  }
}

/**
 * Mencari rujukan SOP klinis paling relevan di LibSQLVector secara fail-safe
 * dengan penyaringan deterministik opsional berdasarkan modality dan bodyPart.
 */
export async function queryClinicalReferences(
  options: QueryClinicalReferencesOptions
): Promise<QueryClinicalReferencesResult> {
  const query = options.query.trim();
  if (!query) {
    return {
      references: [],
      fallbackNotice: 'Query pencarian klinis kosong.',
    };
  }

  const topK = options.topK ?? 3;
  const minScore = options.minScore ?? 0.35;
  const requestedModality = normalizeModalityToken(options.modality);
  const requestedBodyPart = normalizeBodyPartToken(options.bodyPart);
  const embedder = options.embedder || embedTexts;
  const ownsVectorStore = !options.vectorStore;
  const vectorStore = options.vectorStore || createLocalVectorStore();

  try {
    const indexes = await vectorStore.listIndexes();
    if (!indexes.includes(CLINICAL_DOCS_INDEX)) {
      return {
        references: [],
        fallbackNotice:
          'Index referensi klinis lokal belum tersedia. Jalankan "npm run rag:ingest" setelah konfigurasi Bifrost.',
      };
    }

    const stats = await vectorStore.describeIndex({ indexName: CLINICAL_DOCS_INDEX });
    if (stats.count === 0) {
      return {
        references: [],
        fallbackNotice:
          'Index referensi klinis lokal masih kosong. Jalankan "npm run rag:ingest" untuk mengindeks korpus.',
      };
    }

    const [queryVector] = await embedder([query]);
    if (!queryVector || queryVector.length !== stats.dimension) {
      return {
        references: [],
        fallbackNotice: `Dimensi vektor query (${queryVector?.length ?? 0}) tidak cocok dengan index (${stats.dimension}).`,
      };
    }

    const hasFilter = Boolean(requestedModality || requestedBodyPart);
    const fetchTopK = hasFilter ? Math.max(topK * 10, stats.count) : topK;

    const rawHits = await vectorStore.query({
      indexName: CLINICAL_DOCS_INDEX,
      queryVector,
      topK: fetchTopK,
      minScore,
    });

    let filteredHits = rawHits;

    if (requestedModality) {
      filteredHits = filteredHits.filter((hit) => {
        const metaModalities = Array.isArray(hit.metadata?.modalities)
          ? hit.metadata.modalities.map((m: unknown) => normalizeModalityToken(String(m)))
          : [normalizeModalityToken(hit.metadata?.modality)].filter(Boolean);
        return metaModalities.includes(requestedModality);
      });
    }

    if (requestedBodyPart) {
      const bodyPartMatches = filteredHits.filter(
        (hit) => normalizeBodyPartToken(hit.metadata?.bodyPart) === requestedBodyPart
      );
      if (bodyPartMatches.length > 0 || !requestedModality) {
        filteredHits = bodyPartMatches;
      }
    }

    const references: ClinicalReferenceHit[] = filteredHits.slice(0, topK).map((hit) => ({
      id: hit.id,
      sourceFile: String(hit.metadata?.sourceFile || 'unknown.md'),
      section: String(hit.metadata?.section || 'Referensi Klinis'),
      excerpt: String(hit.metadata?.text || ''),
      score: Number(hit.score.toFixed(4)),
      modality: hit.metadata?.modality ? String(hit.metadata.modality) : undefined,
      bodyPart: hit.metadata?.bodyPart ? String(hit.metadata.bodyPart) : undefined,
      referenceIds: hit.metadata?.referenceIds
        ? String(hit.metadata.referenceIds)
        : undefined,
    }));

    if (references.length === 0) {
      return {
        references: [],
        fallbackNotice:
          'Tidak ditemukan kutipan SOP klinis lokal di atas ambang kemiripan untuk modalitas terkait. Gunakan penilaian klinis dokter penanggung jawab.',
      };
    }

    return { references };
  } catch (err: any) {
    return {
      references: [],
      fallbackNotice: `Pencarian RAG klinis tidak tersedia saat ini (${err?.message || 'error tidak diketahui'}).`,
    };
  } finally {
    if (ownsVectorStore) {
      await vectorStore.close();
    }
  }
}

export const searchClinicalReferenceTool = createTool({
  id: 'search_clinical_reference',
  description:
    'Mencari panduan klinis radiologi lokal (PNPK TB Kemenkes, WHO TB CAD, BTS Pleura, PNPK Stroke 2026, PNPK Kanker Paru, ESC PE/ACS, BI-RADS, ACR TI-RADS, ESGE) dengan filter modalitas/area tubuh untuk mendukung rekomendasi klinis tanpa halusinasi.',
  inputSchema: z.object({
    query: z
      .string()
      .trim()
      .min(2)
      .max(400)
      .describe(
        'Kata kunci temuan atau pertanyaan klinis (misal: infiltrat apeks TB TCM GeneXpert atau perdarahan intraserebral stroke)'
      ),
    modality: z
      .string()
      .trim()
      .max(16)
      .optional()
      .describe('Filter modalitas DICOM opsional (DX, CR, CT, ECG, MG, US, ES)'),
    bodyPart: z
      .string()
      .trim()
      .max(32)
      .optional()
      .describe('Filter area tubuh opsional (CHEST, HEAD, HEART, BREAST, THYROID, COLON)'),
    topK: z
      .number()
      .int()
      .min(1)
      .max(8)
      .optional()
      .describe('Jumlah maksimum kutipan referensi (default 3)'),
  }),
  outputSchema: z.object({
    success: z.boolean(),
    references: z.array(
      z.object({
        id: z.string(),
        sourceFile: z.string(),
        section: z.string(),
        excerpt: z.string(),
        score: z.number(),
        modality: z.string().optional(),
        bodyPart: z.string().optional(),
        referenceIds: z.string().optional(),
      })
    ),
    fallbackNotice: z.string().optional(),
  }),
  execute: async ({ query, modality, bodyPart, topK }) => {
    const result = await queryClinicalReferences({
      query,
      modality,
      bodyPart,
      topK: topK ?? 3,
    });

    return {
      success: result.references.length > 0,
      references: result.references,
      fallbackNotice: result.fallbackNotice,
    };
  },
});

export interface CreateClinicalVectorQueryToolOptions {
  vectorStore?: LibSQLVector;
  vectorStoreName?: string;
  indexName?: string;
  model?: MastraEmbeddingModel<string>;
}

/**
 * Factory resmi berbasis @mastra/rag createVectorQueryTool() untuk pencarian semantik
 * pada index LibSQLVector lokal ('clinical_sop_docs').
 */
export function createClinicalVectorQueryTool(
  options: CreateClinicalVectorQueryToolOptions = {}
) {
  const baseOptions = {
    id: 'clinical_sop_vector_query',
    description:
      'Mencari potongan panduan klinis radiologi (PNPK Kemenkes, WHO, BTS, ESC, ACR, ESGE) menggunakan pencarian semantik vektor lokal.',
    indexName: options.indexName || CLINICAL_DOCS_INDEX,
    model: options.model || (embeddingModel as unknown as MastraEmbeddingModel<string>),
    includeSources: true,
  };

  if (options.vectorStore) {
    return createVectorQueryTool({
      ...baseOptions,
      vectorStore: options.vectorStore,
    });
  }

  return createVectorQueryTool({
    ...baseOptions,
    vectorStoreName: options.vectorStoreName || 'vismedVector',
  });
}

export const clinicalVectorQueryTool = createClinicalVectorQueryTool();
