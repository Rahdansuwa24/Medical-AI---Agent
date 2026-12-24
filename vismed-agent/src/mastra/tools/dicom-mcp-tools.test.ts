import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  ALLOWED_DICOM_MCP_TOOLS,
  assertAllowedDicomMcpTool,
  callDicomGatewayMcpTool,
  extractPriorDicomPdfTool,
  queryStudySeriesTool,
  searchPatientStudiesTool,
} from './dicom-mcp-tools';
import { fetchDicomMetadataTool } from './dicom-tool';
import { agent } from '../agents/agent';
import { retrieveSopStep } from '../workflows/radiology-workflow';

function startMockGateway(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        handler(req, res, Buffer.concat(chunks).toString('utf8'));
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind mock HTTP server'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

test('ALLOWED_DICOM_MCP_TOOLS hanya mengizinkan tool read-only dan menolak mutasi PACS sebelum HTTP request', async () => {
  for (const allowed of ALLOWED_DICOM_MCP_TOOLS) {
    assert.equal(assertAllowedDicomMcpTool(allowed), allowed);
  }

  const forbiddenTools = [
    'switch_dicom_node',
    'switch_calling_aet',
    'move_series',
    'delete_study',
    '',
  ];

  for (const forbidden of forbiddenTools) {
    assert.throws(() => assertAllowedDicomMcpTool(forbidden), /read-only/i);
    await assert.rejects(
      () =>
        callDicomGatewayMcpTool(forbidden, {}, { gatewayUrl: 'http://127.0.0.1:1' }),
      /read-only/i
    );
  }
});

test('searchPatientStudiesTool, queryStudySeriesTool, dan extractPriorDicomPdfTool terintegrasi dengan dicom-gateway', async (t) => {
  const { server, url } = await startMockGateway((req, res, body) => {
    if (req.method === 'GET' && req.url?.startsWith('/dicom-mcp/studies')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [
            {
              type: 'text',
              text: JSON.stringify([
                {
                  StudyInstanceUID: '1.2.840.113619.2.55.3.4270889',
                  PatientID: 'PA-2026-089',
                  PatientName: 'Tn. Ahmad Santoso',
                  ModalitiesInStudy: ['DX'],
                  StudyDescription: 'Foto Thorax PA',
                },
              ]),
            },
          ],
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/dicom-mcp/tool') {
      const parsed = JSON.parse(body);
      if (parsed.name === 'query_series') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: JSON.stringify([
                  {
                    SeriesInstanceUID: '1.2.840.113619.2.55.3.4270889.1',
                    Modality: 'DX',
                    SeriesDescription: 'CHEST PA',
                  },
                ]),
              },
            ],
          })
        );
        return;
      }

      if (parsed.name === 'extract_pdf_text_from_dicom') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: 'Laporan radiologi sebelumnya: tidak tampak efusi pleura.',
              },
            ],
          })
        );
        return;
      }
    }

    res.writeHead(404).end();
  });

  const prevUrl = process.env.DICOM_GATEWAY_URL;
  process.env.DICOM_GATEWAY_URL = url;

  t.after(async () => {
    if (prevUrl === undefined) {
      delete process.env.DICOM_GATEWAY_URL;
    } else {
      process.env.DICOM_GATEWAY_URL = prevUrl;
    }
    await closeServer(server);
  });

  const studiesRes = await (searchPatientStudiesTool as any).execute({
    patientId: 'PA-2026-089',
    modality: 'DX',
  });
  assert.equal(studiesRes.success, true);
  assert.equal(studiesRes.studies.length, 1);
  assert.equal(studiesRes.studies[0].PatientID, 'PA-2026-089');

  const seriesRes = await (queryStudySeriesTool as any).execute({
    studyId: '1.2.840.113619.2.55.3.4270889',
  });
  assert.equal(seriesRes.success, true);
  assert.equal(seriesRes.series[0].Modality, 'DX');

  const pdfRes = await (extractPriorDicomPdfTool as any).execute({
    studyId: '1.2.840.113619.2.55.3.4270889',
    seriesInstanceUid: '1.2.840.113619.2.55.3.4270889.1',
    sopInstanceUid: '1.2.840.113619.2.55.3.4270889.1.1',
  });
  assert.equal(pdfRes.success, true);
  assert.match(pdfRes.extractedText, /efusi pleura/i);
});

test('tools read-only dicom-mcp menangani gateway offline tanpa crash', async (t) => {
  const prevUrl = process.env.DICOM_GATEWAY_URL;
  const prevTimeout = process.env.DICOM_GATEWAY_TIMEOUT_MS;
  process.env.DICOM_GATEWAY_URL = 'http://127.0.0.1:1';
  process.env.DICOM_GATEWAY_TIMEOUT_MS = '200';

  t.after(() => {
    if (prevUrl === undefined) {
      delete process.env.DICOM_GATEWAY_URL;
    } else {
      process.env.DICOM_GATEWAY_URL = prevUrl;
    }
    if (prevTimeout === undefined) {
      delete process.env.DICOM_GATEWAY_TIMEOUT_MS;
    } else {
      process.env.DICOM_GATEWAY_TIMEOUT_MS = prevTimeout;
    }
  });

  const res = await (searchPatientStudiesTool as any).execute({ patientId: 'PA-2026-089' });
  assert.equal(res.success, false);
  assert.deepEqual(res.studies, []);
  assert.match(res.message, /Gagal terhubung/i);
});

test('fetchDicomMetadataTool memakai live dicom-gateway bila tersedia dan melaporkan studi yang tidak ditemukan', async (t) => {
  const { server, url } = await startMockGateway((req, res) => {
    if (req.url === '/dicom-mcp/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.url?.startsWith('/dicom-mcp/studies')) {
      if (req.url.includes('1.2.840.113619.2.55.3.4270889')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: JSON.stringify([
                  {
                    StudyInstanceUID: '1.2.840.113619.2.55.3.4270889',
                    PatientID: 'P-LIVE-001',
                    PatientName: 'Tn. Live PACS',
                    PatientAge: '50Y',
                    PatientSex: 'M',
                    ModalitiesInStudy: ['DX'],
                    BodyPartExamined: 'CHEST',
                    StudyDescription: 'Thorax PA Live',
                    ClinicalComplaint: 'Batuk kronis > 2 minggu',
                  },
                ]),
              },
            ],
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: '[]' }] }));
      return;
    }
    res.writeHead(404).end();
  });

  const prevUrl = process.env.DICOM_GATEWAY_URL;
  process.env.DICOM_GATEWAY_URL = url;

  t.after(async () => {
    if (prevUrl === undefined) {
      delete process.env.DICOM_GATEWAY_URL;
    } else {
      process.env.DICOM_GATEWAY_URL = prevUrl;
    }
    await closeServer(server);
  });

  const liveRes = await (fetchDicomMetadataTool as any).execute({
    studyId: '1.2.840.113619.2.55.3.4270889',
  });
  assert.equal(liveRes.success, true);
  assert.equal(liveRes.source, 'dicom_gateway');
  assert.equal(liveRes.data.patientId, 'P-LIVE-001');

  const missing = await (fetchDicomMetadataTool as any).execute({
    studyId: 'STUDY_TB_001',
  });
  assert.equal(missing.success, false);
  assert.equal(missing.source, 'dicom_gateway');
  assert.match(missing.message, /tidak ditemukan di PACS/);
  assert.equal(missing.data, undefined);
});

test('fetchDicomMetadataTool gagal tanpa data simulasi saat gateway offline dan fallback nonaktif', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('offline');
  });
  const previousFlag = process.env.ALLOW_MOCK_FALLBACK;
  t.after(() => {
    if (previousFlag === undefined) {
      delete process.env.ALLOW_MOCK_FALLBACK;
    } else {
      process.env.ALLOW_MOCK_FALLBACK = previousFlag;
    }
  });

  for (const flag of [undefined, 'false']) {
    if (flag === undefined) {
      delete process.env.ALLOW_MOCK_FALLBACK;
    } else {
      process.env.ALLOW_MOCK_FALLBACK = flag;
    }

    for (const studyId of ['STUDY_TB_001', 'STUDY_STROKE_002']) {
      const result = await (fetchDicomMetadataTool as any).execute({ studyId });
      assert.equal(result.success, false);
      assert.equal(result.source, 'dicom_gateway');
      assert.equal(result.data, undefined);
      assert.match(result.message, /tidak terjangkau atau timeout/);
    }
  }
});

test('agent mendaftarkan tool read-only terkurasi dan retrieveSopStep berjalan fail-safe tanpa Bifrost', async () => {
  const registeredTools = Object.keys(await agent.listTools());
  assert.ok(registeredTools.includes('fetch_dicom_metadata'));
  assert.ok(registeredTools.includes('run_onnx_vision_inference'));
  assert.ok(registeredTools.includes('search_clinical_reference'));
  assert.ok(registeredTools.includes('search_patient_studies'));
  assert.ok(registeredTools.includes('query_study_series'));
  assert.ok(registeredTools.includes('extract_prior_dicom_pdf'));

  const stepOutput = await (retrieveSopStep as any).execute({
    inputData: {
      dicom: {
        studyId: 'STUDY_TB_001',
        patientId: 'PA-2026-089',
        patientName: 'Tn. Ahmad Santoso',
        patientAge: '45Y',
        patientSex: 'M',
        modality: 'DX',
        bodyPartExamined: 'CHEST',
        studyDescription: 'Foto Thorax PA',
        clinicalComplaint: 'Batuk berdarah 3 minggu',
      },
      vision: {
        source: 'mock_data',
        modelUsed: 'xray_tuberculosis',
        prediction: 'Tuberculosis Suspected',
        confidence: 0.912,
        findings: [
          { finding: 'Infiltrat apeks paru kanan', severity: 'High', probability: 0.91 },
        ],
      },
    },
  });

  assert.ok(Array.isArray(stepOutput.ragReferences));
  assert.ok(Array.isArray(stepOutput.groundedSources));
});
