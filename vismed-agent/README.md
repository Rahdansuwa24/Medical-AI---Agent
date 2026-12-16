# vismed-agent — DARSI / VisMed Radiology Copilot

Layanan orkestrasi AI radiologi (*on-premise*) berbasis **Mastra** (`@mastra/core` `1.83.0`, Node.js `>= 22.13.0`, TypeScript, port `4111`) yang terhubung dengan ekosistem **vismed-PACS**.

## Arsitektur & Integrasi `vismed-PACS`

- **Mastra AI Engine (`vismed-agent`, port `4111`)**
  - **Deterministic DAG Workflow (`radiologyWorkflow`):** `fetch-dicom-step` → `run-vision-step` → `retrieve-sop-step` (RAG fail-safe) → `generate-report-step` (MedGemma + disclaimer wajib).
  - **Interactive Copilot Agent (`agent`):** Dilengkapi `@mastra/memory` terisolasi per pasien/sesi, guardrail anti *prompt injection*, dan tool *read-only* terkurasi.
- **Koneksi ke `vismed-PACS`:**
  - `vismed-agent` **tidak** menjalankan proses `dicom-mcp` terpisah, melainkan berkomunikasi via HTTP bridge `DICOM_GATEWAY_URL` (`vismed-PACS/apps/dicom-gateway`, port `4000`).
  - **Jalur Metadata & PDF Prior:** `/dicom-mcp/studies` dan `POST /dicom-mcp/tool` (dibatasi `ALLOWED_DICOM_MCP_TOOLS` *read-only* di `src/mastra/tools/dicom-mcp-tools.ts`, dengan fallback ke `mock-dicom.json`).
  - **Jalur Inferensi Visi ONNX:** `src/mastra/tools/onnx-tool.ts` memanggil `POST ${DICOM_GATEWAY_URL}/api/decode-dicom/onnx-analyze` (yang meneruskan ke `ai-vision-service` `POST /analyze` port `5000`) dengan *smart-switch fallback* ke `mock-onnx.json`.
  - **Orthanc PACS (`8042`/`4242`) & OHIF Viewer (`8080`).**

## Konfigurasi Environment (`.env`)

Salin `.env.example` menjadi `.env` dan isi nilai server private Anda (jangan pernah commit `.env` atau menaruh secret di kode):

```ini
BIFROST_BASE_URL=http://localhost:8080/v1
BIFROST_API_KEY=your_bifrost_api_key_here
BIFROST_CHAT_MODEL=llama.cpp/medgemma-1.5-4b-it-q4
BIFROST_FALLBACK_MODEL=llama.cpp/gemma-4-12b-it-q8
BIFROST_EMBEDDING_MODEL=ollama/nomic-embed-text

DICOM_GATEWAY_URL=http://127.0.0.1:4000
ONNX_SERVICE_URL=http://127.0.0.1:5000
ONNX_HEALTH_TIMEOUT_MS=1500
ONNX_ANALYZE_TIMEOUT_MS=25000
# MASTRA_DATA_DIR=./data
```

## Penyimpanan Lokal, RAG, & Zero Cloud Telemetry

- **Zero Cloud Telemetry:** Tidak menggunakan `MastraPlatformExporter` maupun layanan cloud eksternal. Observability lokal dicatat via `MastraStorageExporter` + `SensitiveDataFilter`.
- **Storage Terpusat (`src/mastra/lib/storage-paths.ts`):**
  - `data/mastra.db` (`LibSQLStore` & `LibSQLVector`, terdaftar sebagai `vismedVector`).
  - `data/mastra.duckdb` (`DuckDBStore` dibatasi `memoryLimit: '256MB'`, `threads: 1` untuk VM `3.8 GiB RAM` / `1 vCPU`).
  - Mode `npm test` otomatis memakai `:memory:`.
- **Subsistem RAG (`src/mastra/rag/`):**
  - Model embedding default: `ollama/nomic-embed-text` (**768 dimensi**, otomatis membuat ulang index jika dimensi lama tidak cocok).
  - Korpus klinis Markdown berada di `src/mastra/rag/corpus/` (`pnpk-tb-paru.md`, `pnpk-stroke-akut.md`, `standar-radiologi-toraks.md`, `vismed-clinical-reference.md`).

## Perintah Penting

```bash
npm install          # Pasang dependensi (butuh Node.js >= 22.13.0)
npm run typecheck    # Pemeriksaan tipe TypeScript (tsc --noEmit)
npm test             # Jalankan seluruh unit test lokal (:memory: & mock HTTP)
npm run rag:ingest   # Indeks korpus SOP & katalog tool ke mastra.db (butuh Bifrost aktif)
npm run dev          # Jalankan Mastra Studio & API di http://localhost:4111
npm run build        # Build produksi ke .mastra/output/
npm run start        # Jalankan server hasil build
```

## Menjalankan dengan Docker (Rekomendasi untuk VM Staging)

`Dockerfile` multi-stage berbasis `node:22-bookworm-slim` (non-root `USER node`, port `4111`, volume `/app/data`) disiapkan agar tidak bergantung pada versi Node.js host VM:

```bash
docker build -t vismed-agent:latest .
docker run --rm -p 4111:4111 --env-file .env -v vismed-agent-data:/app/data vismed-agent:latest
```
