import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { isMockFallbackEnabled } from '../lib/mock-fallback';
import { studyIdSchema } from '../lib/validation';

function parseTimeoutMs(rawValue: string | undefined, fallbackMs: number): number {
  const parsed = Number.parseInt(rawValue || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallbackMs;
  }
  return parsed;
}

export const runOnnxVisionTool = createTool({
  id: 'run_onnx_vision_inference',
  description:
    'Menjalankan inferensi model AI Vision ONNX melalui dicom-gateway untuk mendeteksi penyakit atau kelainan radiologis pada citra medis (X-Ray / CT Scan). Mendukung deteksi Tuberkulosis paru (TBC), Stroke perdarahan intrakranial, serta skrining toraks umum.',
  inputSchema: z.object({
    studyId: studyIdSchema.describe(
      'ID Study pemeriksaan yang akan dianalisis citranya (contoh: 1.2.840.113619.2.55.3.4270889 atau STUDY_TB_001)'
    ),
    modality: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{1,16}$/, 'Format modalitas tidak valid.')
      .optional()
      .describe('Modalitas citra medis (misal: DX untuk X-Ray, CT untuk CT Scan)'),
    bodyPart: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{1,32}$/, 'Format bagian tubuh tidak valid.')
      .optional()
      .describe('Bagian tubuh yang diperiksa (misal: CHEST, HEAD)'),
  }),
  outputSchema: z.object({
    source: z.string(),
    success: z.boolean(),
    data: z
      .object({
        studyId: z.string(),
        modelUsed: z.string(),
        modality: z.string().optional(),
        prediction: z.string(),
        confidence: z.number(),
        findings: z.array(
          z.object({
            finding: z.string(),
            severity: z.string(),
            probability: z.number(),
          })
        ),
        recommendationAlert: z.string().optional(),
      })
      .optional(),
    message: z.string().optional(),
  }),
  execute: async ({ studyId, modality, bodyPart }) => {
    const rawGatewayUrl = process.env.DICOM_GATEWAY_URL || 'http://127.0.0.1:4000';
    const dicomGatewayUrl = rawGatewayUrl.replace(/\/+$/, '');
    const healthTimeoutMs = parseTimeoutMs(process.env.ONNX_HEALTH_TIMEOUT_MS, 1500);
    const analyzeTimeoutMs = parseTimeoutMs(process.env.ONNX_ANALYZE_TIMEOUT_MS, 25000);

    let message = 'Hasil inferensi ONNX dari dicom-gateway tidak tersedia.';

    // Smart Switch: Cek kesehatan jalur decode-dicom pada dicom-gateway lalu panggil /api/decode-dicom/onnx-analyze
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), healthTimeoutMs);

      let healthOk = false;
      try {
        const healthRes = await fetch(`${dicomGatewayUrl}/api/decode-dicom/health`, {
          signal: controller.signal,
        });
        healthOk = healthRes.ok;
      } finally {
        clearTimeout(timeoutId);
      }

      if (healthOk) {
        const analyzeController = new AbortController();
        const analyzeTimeoutId = setTimeout(() => analyzeController.abort(), analyzeTimeoutMs);

        try {
          const analyzeRes = await fetch(
            `${dicomGatewayUrl}/api/decode-dicom/onnx-analyze`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ studyId, modality, bodyPart }),
              signal: analyzeController.signal,
            }
          );

          if (analyzeRes.status === 404) {
            return { success: false, source: 'live_dicom_gateway_onnx', message: 'Study ID tidak ditemukan di PACS.' };
          }
          if (analyzeRes.ok) {
            const payload = (await analyzeRes.json()) as any;
            const agentResult = payload?.agentResult;

            if (
              typeof agentResult?.prediction === 'string' &&
              agentResult.prediction.trim() &&
              Number.isFinite(agentResult.confidence)
            ) {
              return {
                source: 'live_dicom_gateway_onnx',
                success: true,
                data: {
                  studyId: agentResult.studyId || studyId,
                  modelUsed: agentResult.modelUsed || payload.domain || 'unknown',
                  modality: agentResult.modality || modality,
                  prediction: agentResult.prediction,
                  confidence: agentResult.confidence,
                  findings: Array.isArray(agentResult.findings)
                    ? agentResult.findings.map((item: any) => ({
                        finding: String(item?.finding || item?.label || 'Unknown'),
                        severity: String(item?.severity || 'low'),
                        probability: Number(item?.probability ?? item?.confidence ?? 0),
                      }))
                    : [],
                  recommendationAlert:
                    agentResult.recommendationAlert || payload?.onnxResult?.warning,
                },
              };
            }
          }
        } finally {
          clearTimeout(analyzeTimeoutId);
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        message = 'Dicom-gateway tidak terjangkau atau timeout.';
      }
      console.warn('[run_onnx_vision_inference]', message);
    }

    if (!isMockFallbackEnabled()) {
      return { success: false, source: 'live_dicom_gateway_onnx', message };
    }

    const { default: mockOnnx } = await import('../mocks/mock-onnx.json');
    if (!Object.prototype.hasOwnProperty.call(mockOnnx, studyId)) {
      return {
        source: 'mock_data',
        success: false,
        message,
      };
    }

    const mockResult = (mockOnnx as Record<string, any>)[studyId];

    return {
      source: 'mock_data',
      success: true,
      message: message + ' Data simulasi lokal.',
      data: mockResult,
    };
  },
});
