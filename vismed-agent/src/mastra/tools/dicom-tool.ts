import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { isMockFallbackEnabled } from '../lib/mock-fallback';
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
    'Mengambil metadata pasien dan modalitas citra DICOM dari PACS melalui dicom-gateway berdasarkan studyId. Fallback simulasi lokal hanya tersedia dengan ALLOW_MOCK_FALLBACK=true.',
  inputSchema: z.object({
    studyId: studyIdSchema,
  }),
  outputSchema: z.object({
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

    let message = 'Metadata dari dicom-gateway tidak tersedia.';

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

        if (res.status === 404) {
          return { success: false, source: 'dicom_gateway', message: 'Study ID tidak ditemukan di PACS.' };
        }
        if (res.ok) {
          const payload = parseMcpToolPayload(res.data);
          const studies = Array.isArray(payload) ? payload : payload?.studies;
          const validResponse = !res.data?.isError && !payload?.error;
          if (validResponse && Array.isArray(studies) && studies.length === 0) {
            return {
              success: false,
              source: 'dicom_gateway',
              message: 'Study ID tidak ditemukan di PACS.',
            };
          }

          const candidates = Array.isArray(studies) ? studies : [payload];
          const study = candidates.find(candidate =>
            (candidate?.StudyInstanceUID || candidate?.studyInstanceUid || candidate?.studyId) === studyId
          );
          if (validResponse && study) {
            return {
              success: true,
              source: 'dicom_gateway',
              data: mapGatewayStudyToMetadata(studyId, study),
            };
          }
        }
      }
    } catch {
      message = 'Dicom-gateway tidak terjangkau atau timeout.';
      console.warn('[fetch_dicom_metadata] Dicom-gateway tidak terjangkau atau timeout.');
    }

    if (!isMockFallbackEnabled()) {
      return { success: false, source: 'dicom_gateway', message };
    }

    const { default: mockDicom } = await import('../mocks/mock-dicom.json');
    if (!Object.prototype.hasOwnProperty.call(mockDicom, studyId)) {
      return {
        success: false,
        source: 'mock_data',
        message,
      };
    }

    const study = (mockDicom as Record<string, any>)[studyId];

    return {
      success: true,
      source: 'mock_data',
      message: message + ' Data simulasi lokal.',
      data: study,
    };
  },
});
