import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import mockDicom from '../mocks/mock-dicom.json';
import { studyIdSchema } from '../lib/validation';

/**
 * Daftar ketat (allowlist) tool read-only dari ChristianHinge/dicom-mcp yang diizinkan.
 * Tool mutasi/administratif seperti switch_dicom_node, switch_calling_aet, dan move_series diblokir.
 */
export const ALLOWED_DICOM_MCP_TOOLS = [
  'verify_connection',
  'query_patients',
  'query_studies',
  'query_series',
  'query_instances',
  'extract_pdf_text_from_dicom',
] as const;

export type AllowedDicomMcpToolName = (typeof ALLOWED_DICOM_MCP_TOOLS)[number];

export function isAllowedDicomMcpTool(name: string): name is AllowedDicomMcpToolName {
  return (ALLOWED_DICOM_MCP_TOOLS as readonly string[]).includes(name);
}

export function getDicomGatewayUrl(): string {
  const raw = (process.env.DICOM_GATEWAY_URL || 'http://127.0.0.1:4000').trim();
  return raw.replace(/\/+$/, '');
}

export async function isDicomGatewayHealthy(
  gatewayUrl: string = getDicomGatewayUrl(),
  timeoutMs: number = 1200
): Promise<boolean> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${gatewayUrl}/dicom-mcp/health`, {
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function callAllowedDicomMcpGatewayTool(
  name: string,
  args: Record<string, unknown> = {},
  gatewayUrl: string = getDicomGatewayUrl(),
  timeoutMs: number = 6000
): Promise<unknown> {
  if (!isAllowedDicomMcpTool(name)) {
    throw new Error(
      `Akses ditolak: tool DICOM MCP "${name}" tidak termasuk dalam allowlist read-only.`
    );
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${gatewayUrl}/dicom-mcp/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, args }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`DICOM Gateway merespons HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

export const searchPatientStudiesTool = createTool({
  id: 'search_patient_studies',
  description:
    'Mencari daftar pemeriksaan/studi radiologi pasien di Orthanc PACS melalui dicom-mcp berdasarkan nama pasien, ID pasien, modalitas (DX/CT/MR), atau tanggal studi.',
  inputSchema: z.object({
    patientId: z
      .string()
      .trim()
      .max(64)
      .optional()
      .describe('ID rekam medis pasien (contoh: P-2026-001)'),
    patientName: z
      .string()
      .trim()
      .max(128)
      .optional()
      .describe('Nama atau sebagian nama pasien untuk pencarian'),
    modality: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{1,16}$/)
      .optional()
      .describe('Filter modalitas radiologi (misal: DX, CR, CT, MR)'),
    studyDate: z
      .string()
      .trim()
      .max(32)
      .optional()
      .describe('Tanggal studi DICOM (YYYYMMDD atau rentang tanggal)'),
  }),
  outputSchema: z.object({
    source: z.enum(['live_dicom_mcp', 'mock_data']),
    success: z.boolean(),
    studies: z.array(z.record(z.string(), z.any())),
    message: z.string().optional(),
  }),
  execute: async ({ patientId, patientName, modality, studyDate }) => {
    const gatewayUrl = getDicomGatewayUrl();
    if (await isDicomGatewayHealthy(gatewayUrl)) {
      try {
        const params = new URLSearchParams();
        if (patientId) params.set('patientId', patientId);
        if (modality) params.set('modality', modality);
        if (studyDate) params.set('studyDate', studyDate);

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        try {
          const res = await fetch(
            `${gatewayUrl}/dicom-mcp/studies?${params.toString()}`,
            { signal: controller.signal }
          );
          if (res.ok) {
            const payload = (await res.json()) as any;
            const list = Array.isArray(payload)
              ? payload
              : Array.isArray(payload?.content)
                ? payload.content
                : [payload];
            return {
              source: 'live_dicom_mcp' as const,
              success: true,
              studies: list,
            };
          }
        } finally {
          clearTimeout(timeoutId);
        }
      } catch {
        // Jatuh ke mock_data bila gateway gagal merespons
      }
    }

    const allMockStudies = Object.values(mockDicom as Record<string, any>);
    const filtered = allMockStudies.filter((item) => {
      if (patientId && item.patientId !== patientId) return false;
      if (
        patientName &&
        !String(item.patientName || '')
          .toLowerCase()
          .includes(patientName.toLowerCase())
      ) {
        return false;
      }
      if (modality && String(item.modality || '').toUpperCase() !== modality.toUpperCase()) {
        return false;
      }
      if (studyDate && item.studyDate !== studyDate) return false;
      return true;
    });

    return {
      source: 'mock_data' as const,
      success: true,
      studies: filtered,
      message:
        filtered.length === 0
          ? 'Tidak ditemukan studi yang cocok pada PACS.'
          : undefined,
    };
  },
});

export const queryStudySeriesTool = createTool({
  id: 'query_study_series',
  description:
    'Mengambil daftar seri citra (SeriesInstanceUID, modalitas, jumlah potongan gambar) di dalam satu Study DICOM dari Orthanc PACS melalui dicom-mcp.',
  inputSchema: z.object({
    studyId: studyIdSchema,
  }),
  outputSchema: z.object({
    source: z.enum(['live_dicom_mcp', 'mock_data']),
    success: z.boolean(),
    series: z.array(z.record(z.string(), z.any())),
    message: z.string().optional(),
  }),
  execute: async ({ studyId }) => {
    const gatewayUrl = getDicomGatewayUrl();
    if (await isDicomGatewayHealthy(gatewayUrl)) {
      try {
        const result = await callAllowedDicomMcpGatewayTool(
          'query_series',
          { study_instance_uid: studyId },
          gatewayUrl
        );
        return {
          source: 'live_dicom_mcp' as const,
          success: true,
          series: Array.isArray(result) ? result : [result as Record<string, any>],
        };
      } catch {
        // Fallback ke mock jika koneksi Orthanc/MCP terputus
      }
    }

    if (Object.prototype.hasOwnProperty.call(mockDicom, studyId)) {
      const study = (mockDicom as Record<string, any>)[studyId];
      return {
        source: 'mock_data' as const,
        success: true,
        series: [
          {
            studyId: study.studyId,
            seriesNumber: 1,
            modality: study.modality,
            bodyPartExamined: study.bodyPartExamined,
            seriesDescription: study.studyDescription,
          },
        ],
      };
    }

    return {
      source: 'mock_data' as const,
      success: false,
      series: [],
      message: `Seri DICOM untuk Study ID "${studyId}" tidak ditemukan.`,
    };
  },
});

export const extractPriorDicomPdfTool = createTool({
  id: 'extract_prior_dicom_pdf',
  description:
    'Mengekstrak teks laporan klinis/radiologi sebelumnya dari instance Encapsulated PDF yang tersimpan di Orthanc PACS melalui dicom-mcp untuk perbandingan riwayat pasien.',
  inputSchema: z.object({
    studyId: studyIdSchema,
    sopInstanceUid: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]{1,128}$/)
      .optional()
      .describe('SOPInstanceUID spesifik dokumen PDF DICOM jika diketahui'),
  }),
  outputSchema: z.object({
    source: z.enum(['live_dicom_mcp', 'unavailable']),
    success: z.boolean(),
    extractedText: z.string().optional(),
    message: z.string().optional(),
  }),
  execute: async ({ studyId, sopInstanceUid }) => {
    const gatewayUrl = getDicomGatewayUrl();
    if (await isDicomGatewayHealthy(gatewayUrl)) {
      try {
        const result = (await callAllowedDicomMcpGatewayTool(
          'extract_pdf_text_from_dicom',
          {
            study_instance_uid: studyId,
            ...(sopInstanceUid ? { sop_instance_uid: sopInstanceUid } : {}),
          },
          gatewayUrl
        )) as any;

        const text =
          typeof result === 'string'
            ? result
            : result?.content?.[0]?.text || JSON.stringify(result);

        return {
          source: 'live_dicom_mcp' as const,
          success: true,
          extractedText: text,
        };
      } catch (err: any) {
        return {
          source: 'unavailable' as const,
          success: false,
          message: `Gagal mengekstrak PDF DICOM: ${err?.message || 'Unknown error'}`,
        };
      }
    }

    return {
      source: 'unavailable' as const,
      success: false,
      message:
        'Layanan dicom-gateway sedang tidak aktif atau tidak terdapat dokumen PDF terenkapsulasi untuk studi ini.',
    };
  },
});
