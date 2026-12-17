import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTool } from '@mastra/core/tools';
import type { LibSQLVector } from '@mastra/libsql';
import { createVectorQueryTool, MDocument } from '@mastra/rag';
import { z } from 'zod';
import { embeddingModel } from '../lib/bifrost';
import { findProjectRoot } from '../lib/storage-paths';
import {
  DEFAULT_EMBEDDING_DIMENSION,
  embedTexts,
  ensureVectorIndex,
  MEDICAL_JOURNAL_INDEX,
  vismedVector,
  type EmbedderFn,
} from './vector-store';

export interface ClinicalDocumentInput {
  sourceId: string;
  title: string;
  content: string;
  modality?: string;
  conditionTag?: string;
  citation?: string;
}

export interface DocumentRagOptions {
  vectorStore?: LibSQLVector;
  embedder?: EmbedderFn;
  dimension?: number;
  indexName?: string;
  corpusDir?: string;
}

export function getDefaultCorpusDir(): string {
  return path.join(
    findProjectRoot(),
    'src',
    'mastra',
    'rag',
    'corpus'
  );
}

/**
 * Memecah dokumen Markdown menggunakan MDocument bawaan @mastra/rag,
 * lalu menyimpan embedding vektornya secara idempoten ke LibSQLVector.
 */
export async function ingestMarkdownDocument(
  docInput: ClinicalDocumentInput,
  options: DocumentRagOptions = {}
): Promise<{ sourceId: string; chunkCount: number; dimension: number }> {
  const vectorStore = options.vectorStore ?? vismedVector;
  const indexName = options.indexName ?? MEDICAL_JOURNAL_INDEX;

  const mdoc = MDocument.fromMarkdown(docInput.content, {
    sourceId: docInput.sourceId,
    title: docInput.title,
    modality: docInput.modality || 'ALL',
    conditionTag: docInput.conditionTag || 'GENERAL',
    citation: docInput.citation || docInput.title,
  });

  const chunks = await mdoc.chunk({
    strategy: 'recursive',
    maxSize: 650,
    overlap: 80,
  });

  const validChunks = chunks.filter((c) => c.text && c.text.trim().length > 0);
  if (validChunks.length === 0) {
    return {
      sourceId: docInput.sourceId,
      chunkCount: 0,
      dimension: options.dimension || DEFAULT_EMBEDDING_DIMENSION,
    };
  }

  const texts = validChunks.map((c) => c.text.trim());
  const vectors = await embedTexts(texts, options.embedder);
  const dimension = vectors[0]?.length || options.dimension || DEFAULT_EMBEDDING_DIMENSION;

  await ensureVectorIndex(vectorStore, indexName, dimension);

  const ids = validChunks.map((_, idx) => {
    const hash = crypto
      .createHash('sha256')
      .update(`${docInput.sourceId}:${idx}:${texts[idx]}`)
      .digest('hex')
      .slice(0, 24);
    return `${docInput.sourceId}-${idx}-${hash}`;
  });

  await vectorStore.upsert({
    indexName,
    ids,
    vectors,
    metadata: validChunks.map((c, idx) => ({
      ...c.metadata,
      sourceId: docInput.sourceId,
      title: docInput.title,
      modality: docInput.modality || 'ALL',
      conditionTag: docInput.conditionTag || 'GENERAL',
      citation: docInput.citation || docInput.title,
      chunkIndex: idx,
      text: texts[idx],
    })),
    deleteFilter: { sourceId: docInput.sourceId },
  });

  return {
    sourceId: docInput.sourceId,
    chunkCount: validChunks.length,
    dimension,
  };
}

function parseFrontmatterMetadata(raw: string, filename: string): {
  body: string;
  title: string;
  modality?: string;
  conditionTag?: string;
  citation?: string;
} {
  const defaultTitle = path.basename(filename, path.extname(filename));
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) {
    const headingMatch = raw.match(/^#\s+(.+)$/m);
    return {
      body: raw,
      title: headingMatch ? headingMatch[1].trim() : defaultTitle,
    };
  }

  const metaBlock = match[1];
  const body = match[2];
  const meta: Record<string, string> = {};
  for (const line of metaBlock.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      meta[key] = val;
    }
  }

  return {
    body,
    title: meta.title || defaultTitle,
    modality: meta.modality,
    conditionTag: meta.conditionTag,
    citation: meta.citation,
  };
}

/**
 * Mengindeks seluruh dokumen .md / .txt (kecuali README.md) di dalam folder corpus/.
 */
export async function ingestCorpusDirectory(
  options: DocumentRagOptions = {}
): Promise<{ filesProcessed: number; totalChunks: number }> {
  const corpusDir = options.corpusDir ?? getDefaultCorpusDir();
  if (!fs.existsSync(corpusDir)) {
    return { filesProcessed: 0, totalChunks: 0 };
  }

  const entries = fs
    .readdirSync(corpusDir)
    .filter(
      (file) =>
        (file.endsWith('.md') || file.endsWith('.txt')) &&
        file.toLowerCase() !== 'readme.md'
    );

  let totalChunks = 0;
  for (const file of entries) {
    const fullPath = path.join(corpusDir, file);
    const raw = fs.readFileSync(fullPath, 'utf8');
    const parsed = parseFrontmatterMetadata(raw, file);
    const sourceId = path.basename(file, path.extname(file));
    const res = await ingestMarkdownDocument(
      {
        sourceId,
        title: parsed.title,
        content: parsed.body,
        modality: parsed.modality,
        conditionTag: parsed.conditionTag,
        citation: parsed.citation,
      },
      options
    );
    totalChunks += res.chunkCount;
  }

  return {
    filesProcessed: entries.length,
    totalChunks,
  };
}

export interface ClinicalKnowledgeMatch {
  id: string;
  title: string;
  citation: string;
  modality: string;
  conditionTag: string;
  excerpt: string;
  score: number;
}

export async function retrieveClinicalKnowledge(
  query: string,
  options: DocumentRagOptions & {
    topK?: number;
    minScore?: number;
    autoIngestIfEmpty?: boolean;
  } = {}
): Promise<ClinicalKnowledgeMatch[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }

  const vectorStore = options.vectorStore ?? vismedVector;
  const indexName = options.indexName ?? MEDICAL_JOURNAL_INDEX;
  const topK = options.topK ?? 3;
  const minScore = options.minScore ?? 0.35;
  const autoIngest = options.autoIngestIfEmpty ?? true;

  const existing = await vectorStore.listIndexes();
  if (!existing.includes(indexName)) {
    if (!autoIngest) return [];
    const ingested = await ingestCorpusDirectory(options);
    if (ingested.totalChunks === 0) return [];
  } else if (autoIngest) {
    const stats = await vectorStore.describeIndex({ indexName });
    if (stats.count === 0) {
      const ingested = await ingestCorpusDirectory(options);
      if (ingested.totalChunks === 0) return [];
    }
  }

  const [queryVector] = await embedTexts([trimmed], options.embedder);
  const results = await vectorStore.query({
    indexName,
    queryVector,
    topK,
  });

  return results
    .filter((r) => Number(r.score || 0) >= minScore)
    .map((r) => {
      const meta = r.metadata || {};
      return {
        id: r.id,
        title: String(meta.title || meta.sourceId || 'Referensi Klinis'),
        citation: String(meta.citation || meta.title || 'Korpus Internal VisMed'),
        modality: String(meta.modality || 'ALL'),
        conditionTag: String(meta.conditionTag || 'GENERAL'),
        excerpt: String(meta.text || r.document || ''),
        score: Number(Number(r.score || 0).toFixed(4)),
      };
    });
}

/**
 * Tool RAG bawaan SDK @mastra/rag (createVectorQueryTool) yang terhubung langsung ke LibSQLVector.
 */
export const mastraVectorQueryTool = createVectorQueryTool({
  id: 'vector_query_medical_journal',
  description:
    'Pencarian vektor langsung pada index medical_journal_index menggunakan SDK @mastra/rag.',
  vectorStore: vismedVector,
  indexName: MEDICAL_JOURNAL_INDEX,
  model: embeddingModel as any,
  includeSources: true,
});

/**
 * Tool RAG Klinis dengan proteksi ambang skor (threshold), auto-ingest korpus, dan sitasi terstruktur.
 */
export const searchClinicalKnowledgeTool = createTool({
  id: 'search_clinical_knowledge',
  description:
    'Mencari bukti literatur dari jurnal medis internal dan protokol panduan klinis radiologi di Vector Database (LibSQLVector) untuk memvalidasi temuan dan rekomendasi tindak lanjut pasien.',
  inputSchema: z.object({
    query: z
      .string()
      .trim()
      .min(3)
      .max(600)
      .describe(
        'Pertanyaan klinis atau temuan radiologi yang ingin dicari rujukan jurnal/pedomannya'
      ),
    topK: z.number().int().min(1).max(6).default(3).optional(),
  }),
  outputSchema: z.object({
    success: z.boolean(),
    references: z.array(
      z.object({
        title: z.string(),
        citation: z.string(),
        modality: z.string(),
        conditionTag: z.string(),
        excerpt: z.string(),
        score: z.number(),
      })
    ),
    notice: z.string().optional(),
  }),
  execute: async ({ query, topK }) => {
    try {
      const refs = await retrieveClinicalKnowledge(query, { topK: topK ?? 3 });
      if (refs.length === 0) {
        return {
          success: true,
          references: [],
          notice:
            'Belum ada kutipan jurnal medis internal yang melampaui ambang kemiripan untuk kueri ini. Gunakan pertimbangan klinis standar dokter spesialis.',
        };
      }
      return {
        success: true,
        references: refs.map(({ id: _id, ...rest }) => rest),
      };
    } catch (err: any) {
      return {
        success: false,
        references: [],
        notice: `Pencarian RAG sementara tidak tersedia: ${err?.message || 'Unknown error'}`,
      };
    }
  },
});
