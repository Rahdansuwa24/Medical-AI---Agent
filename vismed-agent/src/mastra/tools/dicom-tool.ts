import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import mockDicom from '../mocks/mock-dicom.json';
import { studyIdSchema } from '../lib/validation';
import {
  fetchJsonWithTimeout,
  getDicomGatewayUrl,
  parseGatewayTimeoutMs,
  parseMcpToolPayload,
} from './dicom-mcp-tools';

function mapGatewayStudyToMetadata(studyId: string, rawStudy: Record<string, any>) {
  const modalities = rawStudy.ModalitiesInStudy || rawStudy.Modality || rawStudy.modality;
  const modality = Array.isArray(modalities)
    ? String(modalities[0] || 'UNKNOWN')
    : String(modalities || 'UNKNOWN');

  return {
    studyId: String(rawStudy.StudyInstanceUID || rawStudy.studyInstanceUid || rawStudy.studyId || studyId),
    patientId: String(rawStudy.PatientID || rawStudy.patientId || 'UNKNOWN'),
    patientName: String(rawStudy.PatientName || rawStudy.patientName || 'Anonim'),
    patientAge: String(rawStudy.PatientAge || rawStudy.patientAge || 'N/A'),
    patientSex: String(rawStudy.PatientSex || rawStudy.patientSex || 'O'),
    modality,
    bodyPartExamined: String(
      rawStudy.BodyPartExamined || rawStudy.bodyPartExamined || 'UNSPECIFIED'
    ),
    studyDescription: String(
      rawStudy.StudyDescription || rawStudy.studyDescription || 'Pemeriksaan Radiologi DICOM'
    ),
    studyDate: rawStudy.StudyDate || rawStudy.studyDate ? String(rawStudy.StudyDate || rawStudy.studyDate) : undefined,
    clinicalComplaint: String(
      rawStudy.ClinicalComplaint ||
        rawStudy.clinicalComplaint ||
        rawStudy.ReasonForStudy ||
        rawStudy.StudyDescription ||
        'Tidak ada catatan keluhan klinis pada metadata DICOM.'
    ),
    referringPhysician:
      rawStudy.ReferringPhysicianName || rawStudy.referringPhysician
        ? String(rawStudy.ReferringPhysicianName || rawStudy.referringPhysician)
        : undefined,
  };
}

export const fetchDicomMetadataTool = createTool({
  id: 'fetch_dicom_metadata',
  description:
    'Mengambil metadata pasien dan modalitas citra DICOM dari PACS (via dicom-gateway atau fallback mock tervalidasi) berdasarkan ID pemeriksaan (studyId).',
  inputSchema: z.object({
    studyId: studyIdSchema,
  }),
  outputSchema: z.object({
    source: z.enum(['live_dicom_mcp', 'mock_data']).optional(),
    success: z.boolean(),
    source: z.string().optional(),
    data: z
      .object({
        studyId: z.string(),
        patientId: z.string(),
        patientName: z.string(),
        patientAge: z.string(),
        patientSex: z.string(),
        modality: z.string(),
        bodyPartExamined: z.string(),
        studyDescription: z.string(),
        studyDate: z.string().optional(),
        clinicalComplaint: z.string(),
        referringPhysician: z.string().optional(),
      })
      .optional(),
    message: z.string().optional(),
  }),
  execute: async ({ studyId }) => {
    const gatewayUrl = getDicomGatewayUrl();
    const healthTimeoutMs = parseGatewayTimeoutMs(
      process.env.DICOM_GATEWAY_HEALTH_TIMEOUT_MS,
      1000
    );
    const queryTimeoutMs = parseGatewayTimeoutMs(
      process.env.DICOM_GATEWAY_TIMEOUT_MS,
      5000
    );

    // Smart Switch: Cek kesehatan dicom-gateway lalu query metadata studi via /dicom-mcp/studies
    try {
      const health = await fetchJsonWithTimeout(
        `${gatewayUrl}/dicom-mcp/health`,
        { method: 'GET' },
        healthTimeoutMs
      );

      if (health.ok) {
        const res = await fetchJsonWithTimeout(
          `${gatewayUrl}/dicom-mcp/studies?studyInstanceUid=${encodeURIComponent(studyId)}`,
          { method: 'GET' },
          queryTimeoutMs
        );

        if (res.ok) {
          const payload = parseMcpToolPayload(res.data);
          const list = Array.isArray(payload)
            ? payload
            : Array.isArray(payload?.studies)
              ? payload.studies
              : payload && typeof payload === 'object' && !payload.error
                ? [payload]
                : [];

          if (list.length > 0 && list[0] && typeof list[0] === 'object') {
            return {
              success: true,
              source: 'dicom_gateway',
              data: mapGatewayStudyToMetadata(studyId, list[0]),
            };
          }
        }
      }
    } catch {
      // Fallback aman ke data mock lokal bila dicom-gateway offline atau tidak terjangkau
    }

    if (!Object.prototype.hasOwnProperty.call(mockDicom, studyId)) {
      return {
        source: 'mock_data' as const,
        success: false,
        source: 'mock_data',
        message: `Data pemeriksaan DICOM untuk Study ID "${studyId}" tidak ditemukan di server PACS.`,
      };
    }

    const study = (mockDicom as Record<string, any>)[studyId];

    return {
      source: 'mock_data' as const,
      success: true,
      source: 'mock_data',
      data: study,
    };
  },
});
