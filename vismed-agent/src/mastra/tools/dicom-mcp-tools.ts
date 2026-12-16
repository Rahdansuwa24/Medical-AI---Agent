import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { studyIdSchema } from '../lib/validation';

export const ALLOWED_DICOM_MCP_TOOLS = [
  'verify_connection',
  'query_patients',
  'query_studies',
  'query_series',
  'query_instances',
  'extract_pdf_text_from_dicom',
] as const;

export type AllowedDicomMcpTool = (typeof ALLOWED_DICOM_MCP_TOOLS)[number];

const ALLOWED_TOOL_SET = new Set<string>(ALLOWED_DICOM_MCP_TOOLS);

const safeTokenSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{1,128}$/, 'Format parameter DICOM tidak valid.')
  .refine(
    (val) => !val.includes('..') && !val.startsWith('.') && !val.endsWith('.'),
    'Urutan titik beruntun (..) atau titik di awal/akhir tidak diperbolehkan.'
  );

export function getDicomGatewayUrl(overrideUrl?: string): string {
  const raw = overrideUrl || process.env.DICOM_GATEWAY_URL || 'http://127.0.0.1:4000';
  return raw.trim().replace(/\/+$/, '');
}

export function parseGatewayTimeoutMs(rawValue: string | undefined, fallbackMs: number): number {
  const parsed = Number.parseInt(rawValue || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallbackMs;
  }
  return parsed;
}

/**
 * Memastikan hanya tool read-only terkurasi yang dapat dipanggil melalui dicom-gateway.
 * Tool mutasi (switch_dicom_node, switch_calling_aet, move_series) diblokir secara eksplisit.
 */
export function assertAllowedDicomMcpTool(toolName: string): AllowedDicomMcpTool {
  const normalized = String(toolName || '').trim();
  if (!ALLOWED_TOOL_SET.has(normalized)) {
    throw new Error(
      `Tool DICOM MCP "${normalized}" ditolak oleh kebijakan read-only (hanya mengizinkan: ${ALLOWED_DICOM_MCP_TOOLS.join(', ')}).`
    );
  }
  return normalized as AllowedDicomMcpTool;
}

export async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 5000
): Promise<{ ok: boolean; status: number; data: any }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    const text = await response.text();
    let data: any = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { rawText: text };
      }
    }
    return {
      ok: response.ok,
      status: response.status,
      data,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Mengekstrak payload terstruktur dari respon MCP CallToolResult maupun JSON langsung.
 */
export function parseMcpToolPayload(rawResult: any): any {
  if (!rawResult || typeof rawResult !== 'object') {
    return rawResult;
  }

  if (Array.isArray(rawResult.content)) {
    const textParts = rawResult.content
      .filter((item: any) => item && item.type === 'text' && typeof item.text === 'string')
      .map((item: any) => item.text);

    if (textParts.length === 1) {
      try {
        return JSON.parse(textParts[0]);
      } catch {
        return textParts[0];
      }
    }
    if (textParts.length > 1) {
      return textParts.join('\n');
    }
  }

  return rawResult;
}

export interface CallDicomGatewayMcpToolOptions {
  gatewayUrl?: string;
  timeoutMs?: number;
}

/**
 * Memanggil POST /dicom-mcp/tool pada dicom-gateway setelah melewati validasi allowlist read-only.
 */
export async function callDicomGatewayMcpTool(
  toolName: string,
  args: Record<string, unknown> = {},
  options: CallDicomGatewayMcpToolOptions = {}
): Promise<any> {
  const allowedName = assertAllowedDicomMcpTool(toolName);
  const gatewayUrl = getDicomGatewayUrl(options.gatewayUrl);
  const timeoutMs =
    options.timeoutMs ?? parseGatewayTimeoutMs(process.env.DICOM_GATEWAY_TIMEOUT_MS, 5000);

  const response = await fetchJsonWithTimeout(
    `${gatewayUrl}/dicom-mcp/tool`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: allowedName, args }),
    },
    timeoutMs
  );

  if (!response.ok) {
    const errMsg =
      response.data?.error || `dicom-gateway mengembalikan status HTTP ${response.status}`;
    throw new Error(String(errMsg));
  }

  return parseMcpToolPayload(response.data);
}

export const searchPatientStudiesTool = createTool({
  id: 'search_patient_studies',
  description:
    'Mencari daftar studi pemeriksaan radiologi pasien di PACS secara read-only melalui dicom-gateway (/dicom-mcp/studies).',
  inputSchema: z.object({
    patientId: safeTokenSchema.optional().describe('ID pasien (PatientID di PACS)'),
    studyInstanceUid: studyIdSchema.optional().describe('StudyInstanceUID spesifik'),
    modality: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{1,16}$/)
      .optional()
      .describe('Filter modalitas (DX, CT, MR, CR)'),
    studyDate: z
      .string()
      .trim()
      .regex(/^[0-9-]{4,17}$/)
      .optional()
      .describe('Tanggal studi format YYYYMMDD atau YYYYMMDD-YYYYMMDD'),
    accessionNumber: safeTokenSchema.optional().describe('Accession number pemeriksaan'),
  }),
  outputSchema: z.object({
    success: z.boolean(),
    source: z.string(),
    studies: z.array(z.record(z.string(), z.any())),
    message: z.string().optional(),
  }),
  execute: async ({ patientId, studyInstanceUid, modality, studyDate, accessionNumber }) => {
    const gatewayUrl = getDicomGatewayUrl();
    const timeoutMs = parseGatewayTimeoutMs(process.env.DICOM_GATEWAY_TIMEOUT_MS, 5000);

    const params = new URLSearchParams();
    if (patientId) params.set('patientId', patientId);
    if (studyInstanceUid) params.set('studyInstanceUid', studyInstanceUid);
    if (modality) params.set('modality', modality);
    if (studyDate) params.set('studyDate', studyDate);
    if (accessionNumber) params.set('accessionNumber', accessionNumber);

    const queryString = params.toString();
    const endpoint = `${gatewayUrl}/dicom-mcp/studies${queryString ? `?${queryString}` : ''}`;

    try {
      const response = await fetchJsonWithTimeout(endpoint, { method: 'GET' }, timeoutMs);
      if (!response.ok) {
        return {
          success: false,
          source: 'dicom_gateway',
          studies: [],
          message:
            response.data?.error ||
            `Pencarian studi gagal dengan status HTTP ${response.status}.`,
        };
      }

      const payload = parseMcpToolPayload(response.data);
      const studies = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.studies)
          ? payload.studies
          : payload && typeof payload === 'object'
            ? [payload]
            : [];

      return {
        success: true,
        source: 'dicom_gateway',
        studies,
      };
    } catch (err: any) {
      return {
        success: false,
        source: 'dicom_gateway',
        studies: [],
        message: `Gagal terhubung ke dicom-gateway (${err?.message || 'network error'}).`,
      };
    }
  },
});

export const queryStudySeriesTool = createTool({
  id: 'query_study_series',
  description:
    'Mengambil daftar seri (series) dalam suatu studi DICOM secara read-only menggunakan tool terkurasi query_series.',
  inputSchema: z.object({
    studyId: studyIdSchema,
  }),
  outputSchema: z.object({
    success: z.boolean(),
    source: z.string(),
    series: z.array(z.record(z.string(), z.any())),
    message: z.string().optional(),
  }),
  execute: async ({ studyId }) => {
    try {
      const payload = await callDicomGatewayMcpTool('query_series', {
        study_instance_uid: studyId,
      });

      const series = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.series)
          ? payload.series
          : payload && typeof payload === 'object'
            ? [payload]
            : [];

      return {
        success: true,
        source: 'dicom_gateway',
        series,
      };
    } catch (err: any) {
      return {
        success: false,
        source: 'dicom_gateway',
        series: [],
        message: `Gagal mengambil daftar series untuk "${studyId}" (${err?.message || 'error'}).`,
      };
    }
  },
});

export const extractPriorDicomPdfTool = createTool({
  id: 'extract_prior_dicom_pdf',
  description:
    'Mengekstrak teks laporan PDF terdahulu yang terenkapsulasi di objek DICOM (read-only) untuk konteks pemeriksaan lanjutan.',
  inputSchema: z.object({
    studyId: studyIdSchema,
    seriesInstanceUid: safeTokenSchema.describe('SeriesInstanceUID yang berisi Encapsulated PDF'),
    sopInstanceUid: safeTokenSchema.describe('SOPInstanceUID objek DICOM PDF'),
  }),
  outputSchema: z.object({
    success: z.boolean(),
    source: z.string(),
    extractedText: z.string().optional(),
    message: z.string().optional(),
  }),
  execute: async ({ studyId, seriesInstanceUid, sopInstanceUid }) => {
    try {
      const payload = await callDicomGatewayMcpTool('extract_pdf_text_from_dicom', {
        study_instance_uid: studyId,
        series_instance_uid: seriesInstanceUid,
        sop_instance_uid: sopInstanceUid,
      });

      const extractedText =
        typeof payload === 'string'
          ? payload
          : payload?.text || payload?.extractedText || JSON.stringify(payload);

      return {
        success: true,
        source: 'dicom_gateway',
        extractedText,
      };
    } catch (err: any) {
      return {
        success: false,
        source: 'dicom_gateway',
        message: `Gagal mengekstrak laporan PDF prior (${err?.message || 'error'}).`,
      };
    }
  },
});
