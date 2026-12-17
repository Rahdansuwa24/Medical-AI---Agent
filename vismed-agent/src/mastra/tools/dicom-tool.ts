import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import mockDicom from '../mocks/mock-dicom.json';
import { studyIdSchema } from '../lib/validation';
import { getDicomGatewayUrl, isDicomGatewayHealthy } from './dicom-mcp-tools';

function normalizeGatewayStudyRecord(
  raw: Record<string, any>,
  studyId: string
): {
  studyId: string;
  patientId: string;
  patientName: string;
  patientAge: string;
  patientSex: string;
  modality: string;
  bodyPartExamined: string;
  studyDescription: string;
  studyDate?: string;
  clinicalComplaint: string;
  referringPhysician?: string;
} | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  return {
    studyId: String(raw.studyId || raw.StudyInstanceUID || raw.study_instance_uid || studyId),
    patientId: String(raw.patientId || raw.PatientID || raw.patient_id || 'ANONYMIZED'),
    patientName: String(raw.patientName || raw.PatientName || raw.patient_name || 'Pasien Anonim'),
    patientAge: String(raw.patientAge || raw.PatientAge || raw.patient_age || '-'),
    patientSex: String(raw.patientSex || raw.PatientSex || raw.patient_sex || '-'),
    modality: String(
      raw.modality || raw.ModalitiesInStudy || raw.modality_in_study || 'OT'
    ),
    bodyPartExamined: String(
      raw.bodyPartExamined || raw.BodyPartExamined || raw.body_part_examined || 'UNKNOWN'
    ),
    studyDescription: String(
      raw.studyDescription || raw.StudyDescription || raw.study_description || 'Pemeriksaan Radiologi'
    ),
    studyDate: raw.studyDate || raw.StudyDate || raw.study_date || undefined,
    clinicalComplaint: String(
      raw.clinicalComplaint ||
        raw.ReasonForStudy ||
        raw.AdmittingDiagnosesDescription ||
        'Evaluasi radiologis sesuai indikasi klinis'
    ),
    referringPhysician:
      raw.referringPhysician || raw.ReferringPhysicianName || undefined,
  };
}

export const fetchDicomMetadataTool = createTool({
  id: 'fetch_dicom_metadata',
  description:
    'Mengambil metadata pasien dan modalitas citra DICOM dari Orthanc PACS (via dicom-mcp gateway) berdasarkan ID pemeriksaan (studyId). Mengembalikan informasi pasien, usia, jenis kelamin, keluhan klinis, modalitas (DX/CT), dan deskripsi pemeriksaan.',
  inputSchema: z.object({
    studyId: studyIdSchema,
  }),
  outputSchema: z.object({
    source: z.enum(['live_dicom_mcp', 'mock_data']).optional(),
    success: z.boolean(),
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

    // Smart-Switch: Gunakan dicom-gateway (dicom-mcp) jika aktif
    if (await isDicomGatewayHealthy(gatewayUrl)) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        try {
          const params = new URLSearchParams({ studyInstanceUid: studyId });
          const res = await fetch(
            `${gatewayUrl}/dicom-mcp/studies?${params.toString()}`,
            { signal: controller.signal }
          );
          if (res.ok) {
            const payload = (await res.json()) as any;
            const candidate = Array.isArray(payload)
              ? payload[0]
              : payload?.studies?.[0] || payload?.data || payload;
            const normalized =
              candidate && Object.keys(candidate).length > 0
                ? normalizeGatewayStudyRecord(candidate, studyId)
                : null;
            if (normalized) {
              return {
                source: 'live_dicom_mcp' as const,
                success: true,
                data: normalized,
              };
            }
          }
        } finally {
          clearTimeout(timeoutId);
        }
      } catch {
        // Otomatis fallback ke mock data bila gateway tidak merespons
      }
    }

    if (!Object.prototype.hasOwnProperty.call(mockDicom, studyId)) {
      return {
        source: 'mock_data' as const,
        success: false,
        message: `Data pemeriksaan DICOM untuk Study ID "${studyId}" tidak ditemukan di server PACS.`,
      };
    }

    const study = (mockDicom as Record<string, any>)[studyId];

    return {
      source: 'mock_data' as const,
      success: true,
      data: study,
    };
  },
});
