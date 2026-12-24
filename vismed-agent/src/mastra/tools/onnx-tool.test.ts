import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runOnnxVisionTool } from './onnx-tool';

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

test('runOnnxVisionTool memanggil DICOM_GATEWAY_URL/api/decode-dicom/onnx-analyze dan memetakan agentResult', async (t) => {
  let receivedPayload: any = null;
  let calledPaths: string[] = [];

  const { server, url } = await startMockGateway((req, res, body) => {
    calledPaths.push(`${req.method} ${req.url}`);
    if (req.method === 'GET' && req.url === '/api/decode-dicom/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'decode-dicom' }));
      return;
    }

    if (req.method === 'POST' && req.url === '/api/decode-dicom/onnx-analyze') {
      receivedPayload = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'OK',
          studyId: receivedPayload.studyId,
          domain: 'xray_tuberculosis',
          agentResult: {
            studyId: receivedPayload.studyId,
            modelUsed: 'xray_tuberculosis',
            modality: 'DX',
            status: 'ok',
            prediction: 'Tuberculosis',
            confidence: 0.91,
            findings: [
              { finding: 'Tuberculosis', severity: 'high', probability: 0.91 },
              { finding: 'Normal', severity: 'normal', probability: 0.21 },
            ],
            findingsText: 'Model AI Vision (xray_tuberculosis): Indikasi kuat Tuberculosis',
            recommendationAlert: 'AI findings require validation by a qualified clinician.',
          },
        })
      );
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

  const result = await (runOnnxVisionTool as any).execute({
    studyId: '1.2.840.113619.2.55.3.4270889',
    modality: 'DX',
    bodyPart: 'CHEST',
  });

  assert.deepEqual(calledPaths, [
    'GET /api/decode-dicom/health',
    'POST /api/decode-dicom/onnx-analyze',
  ]);
  assert.deepEqual(receivedPayload, {
    studyId: '1.2.840.113619.2.55.3.4270889',
    modality: 'DX',
    bodyPart: 'CHEST',
  });
  assert.equal(result.source, 'live_dicom_gateway_onnx');
  assert.equal(result.success, true);
  assert.equal(result.data.modelUsed, 'xray_tuberculosis');
  assert.equal(result.data.prediction, 'Tuberculosis');
  assert.equal(result.data.confidence, 0.91);
  assert.equal(result.data.findings.length, 2);
});

test('runOnnxVisionTool menangani status domain_mismatch dari dicom-gateway secara aman', async (t) => {
  const { server, url } = await startMockGateway((req, res) => {
    if (req.url === '/api/decode-dicom/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (req.url === '/api/decode-dicom/onnx-analyze') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'OK',
          domain: 'ct_brain_stroke',
          agentResult: {
            studyId: '1.2.840.999.2',
            modelUsed: 'ct_brain_stroke',
            modality: 'CT',
            status: 'domain_mismatch',
            prediction: 'DOMAIN_MISMATCH',
            confidence: 0,
            findings: [],
            recommendationAlert: 'Kritikal Mismatch: Citra tidak sesuai domain model.',
          },
        })
      );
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

  const result = await (runOnnxVisionTool as any).execute({
    studyId: '1.2.840.999.2',
    modality: 'CT',
    bodyPart: 'HEAD',
  });

  assert.equal(result.source, 'live_dicom_gateway_onnx');
  assert.equal(result.success, true);
  assert.equal(result.data.prediction, 'DOMAIN_MISMATCH');
  assert.match(result.data.recommendationAlert, /Mismatch/i);
});

test('runOnnxVisionTool memakai simulasi hanya dengan flag eksplisit saat gateway mengembalikan 502', async (t) => {
  const { server, url } = await startMockGateway((req, res) => {
    if (req.url === '/api/decode-dicom/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (req.url === '/api/decode-dicom/onnx-analyze') {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', error: 'ONNX Vision service down' }));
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
      const result = await (runOnnxVisionTool as any).execute({ studyId });
      assert.equal(result.success, false);
      assert.equal(result.source, 'live_dicom_gateway_onnx');
      assert.equal(result.data, undefined);
      assert.match(result.message, /inferensi ONNX dari dicom-gateway tidak tersedia/);
    }
  }

  process.env.ALLOW_MOCK_FALLBACK = 'true';
  const fallbackValid = await (runOnnxVisionTool as any).execute({
    studyId: 'STUDY_TB_001',
  });
  assert.equal(fallbackValid.source, 'mock_data');
  assert.equal(fallbackValid.success, true);
  assert.match(fallbackValid.message, /data simulasi lokal/i);
  assert.equal(fallbackValid.data.prediction, 'Tuberculosis Suspected');

  const fallbackUnknown = await (runOnnxVisionTool as any).execute({
    studyId: '1.2.840.999.unknown',
  });
  assert.equal(fallbackUnknown.source, 'mock_data');
  assert.equal(fallbackUnknown.success, false);
});

test('runOnnxVisionTool memakai simulasi dengan flag eksplisit saat gateway tidak dapat dijangkau', async (t) => {
  const previousFlag = process.env.ALLOW_MOCK_FALLBACK;
  t.after(() => {
    if (previousFlag === undefined) {
      delete process.env.ALLOW_MOCK_FALLBACK;
    } else {
      process.env.ALLOW_MOCK_FALLBACK = previousFlag;
    }
  });
  process.env.ALLOW_MOCK_FALLBACK = 'true';

  const prevUrl = process.env.DICOM_GATEWAY_URL;
  const prevHealthTimeout = process.env.ONNX_HEALTH_TIMEOUT_MS;
  process.env.DICOM_GATEWAY_URL = 'http://127.0.0.1:1';
  process.env.ONNX_HEALTH_TIMEOUT_MS = '200';

  t.after(() => {
    if (prevUrl === undefined) {
      delete process.env.DICOM_GATEWAY_URL;
    } else {
      process.env.DICOM_GATEWAY_URL = prevUrl;
    }
    if (prevHealthTimeout === undefined) {
      delete process.env.ONNX_HEALTH_TIMEOUT_MS;
    } else {
      process.env.ONNX_HEALTH_TIMEOUT_MS = prevHealthTimeout;
    }
  });

  const result = await (runOnnxVisionTool as any).execute({
    studyId: 'STUDY_STROKE_002',
  });
  assert.equal(result.source, 'mock_data');
  assert.equal(result.success, true);
  assert.match(result.message, /tidak terjangkau atau timeout/);
  assert.match(result.message, /simulasi/);
  assert.equal(result.data.modelUsed, 'ct_brain_stroke');
});
