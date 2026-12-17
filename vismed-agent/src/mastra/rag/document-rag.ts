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
  vectorStore?: LibSQLVector;
  embedder?: EmbedTextsFn;
}

export interface QueryClinicalReferencesResult {
  references: ClinicalReferenceHit[];
  fallbackNotice?: string;
}

export function getDefaultCorpusDir(): string {
  return path.join(findProjectRoot(), 'src', 'mastra', 'rag', 'corpus');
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
 * Membaca seluruh file Markdown korpus klinis (kecuali README.md), melakukan chunking via MDocument,
 * membuat embedding 768-dim, dan menyimpan secara idempoten ke LibSQLVector.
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
 * Mencari rujukan SOP klinis paling relevan di LibSQLVector secara fail-safe.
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

    const hits = await vectorStore.query({
      indexName: CLINICAL_DOCS_INDEX,
      queryVector,
      topK,
      minScore,
    });

    const references: ClinicalReferenceHit[] = hits.map((hit) => ({
      id: hit.id,
      sourceFile: String(hit.metadata?.sourceFile || 'vismed-clinical-reference.md'),
      section: String(hit.metadata?.section || 'Referensi Klinis'),
      excerpt: String(hit.metadata?.text || ''),
      score: Number(hit.score.toFixed(4)),
    }));

    if (references.length === 0) {
      return {
        references: [],
        fallbackNotice:
          'Tidak ditemukan kutipan SOP klinis lokal di atas ambang kemiripan. Gunakan penilaian klinis dokter penanggung jawab.',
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
    'Mencari panduan klinis radiologi lokal (PNPK TB Kemenkes, PNPK Stroke/PERDOSNI, PDSRI Toraks) dari basis vektor on-premise untuk mendukung rekomendasi klinis tanpa halusinasi.',
  inputSchema: z.object({
    query: z
      .string()
      .trim()
      .min(2)
      .max(400)
      .describe('Kata kunci temuan atau pertanyaan klinis (misal: infiltrat apeks TB TCM GeneXpert atau perdarahan intraserebral stroke)'),
    topK: z.number().int().min(1).max(8).optional().describe('Jumlah maksimum kutipan referensi (default 3)'),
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
      })
    ),
    fallbackNotice: z.string().optional(),
  }),
  execute: async ({ query, topK }) => {
    const result = await queryClinicalReferences({
      query,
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
      'Mencari potongan panduan klinis radiologi (PNPK Kemenkes, PERDOSNI, PDSRI) menggunakan pencarian semantik vektor lokal.',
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

