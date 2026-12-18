# Laporan Perbandingan Read-Only: Agentic Platform (Web Tim) vs Mastra (`vismed-agent`) untuk DARSI / VisMed Radiology Copilot

**Tanggal Audit:** 17 Desember 2026  
**Sifat Laporan:** *Read-Only* (tanpa perubahan kode `vismed-agent` maupun `vismed-PACS`, tanpa eksekusi live ke platform)  
**Sumber Fakta:**
1. Tangkapan layar Dashboard **Agentic Platform (Control Plane)** dan dokumen **Panduan Penggunaan Platform Agentic & Konsumsi Public API** yang diberikan pengguna.
2. Kode aktual **`vismed-agent`** pada branch `pengembangan-agent-ver` (commit `558f8d5`, `npm run typecheck` + `npm run build` + `26/26` unit test lokal lulus).
3. Kondisi VM staging **`vm-pacs`** (`1 vCPU`, `3.8 GiB RAM`, 5 container Docker *healthy*, `dicom-gateway` aktif di port `4000`, `onnx-vision.service` port `5000` sedang *crash-looping* `203/EXEC`, Node.js host `v20.20.2`).

---

## 1. Ringkasan Eksekutif & Verdict ("Enak Mana?")

Kedua platform sama-sama kuat, tetapi **berbeda kelas dan posisi arsitektur**:

- **Untuk inti klinis DARSI / VisMed Radiology Copilot pada tahap saat ini (single-hospital VM `3.8 GiB` & Proyek Akhir):**  
  **Lebih enak dan paling aman tetap memakai `Mastra (vismed-agent)`** sebagai *core diagnostic engine*. Alasan utamanya: alur kerja `fetch-dicom -> run-onnx -> retrieve-sop -> generate-report` sudah berjalan secara **deterministik murni di kode (tanpa pemborosan token LLM di tiap langkah)**, sudah memiliki **smart-switch fallback otomatis** ke `mock-dicom.json` / `mock-onnx.json` saat `dicom-gateway` atau `onnx-vision` (`502`) bermasalah, sudah mengunci **RAM DuckDB (`256MB`, `1` thread)** untuk VM kecil, dan seluruh komponennya (`BifrostGateway`, RAG 768-dim, korpus PNPK, read-only MCP, `Dockerfile`, dan 26 unit test) sudah selesai dan berada di bawah kendali penuh Anda.

- **Untuk pengelolaan multi-tenant, manajemen tim, demo UI, dan lapisan *API Gateway + Human-in-the-Loop* (`/v1`):**  
  **Lebih enak memakai `Agentic Platform (Web Tim)`** apabila platform tersebut dipastikan berjalan *on-premise* dan dapat mengakses jaringan PACS/Bifrost. Panduan resmi platform menunjukkan bahwa hampir semua fitur manajemen yang belum ada di `vismed-agent` (RBAC, upload RAG `.pdf`/`.txt` via UI, audit latensi & total token di menu `Runs`, SSE + `/approval` bawaan, serta API Token `agt_...`) sudah siap pakai tanpa menulis kode admin tambahan.

**Kesimpulan Praktis:** Jangan langsung membuang `vismed-agent` untuk migrasi total sebelum 4 hal krusial pada Bagian 5 terjawab. Pilihan paling matang adalah **mempertahankan `vismed-agent` sebagai mesin inti**, atau menerapkan **pola Hybrid** (Agentic Platform di lapisan *control plane* / *BFF approval*, memanggil endpoint deterministik `vismed-agent` atau `dicom-gateway` sebagai HTTP tool).

---

## 2. Profil Singkat Kedua Platform

### A. Agentic Platform (Control Plane — Web Buatan Tim)
Platform manajemen dan runtime agen berbasis web (*low-code / declarative spec*):
- **Manajemen & RBAC:** Multi-tenant (misal tenant `hcm` `/klaim-bpjs`), peran `Super Admin`, `Developer`, dan `User`, serta undangan anggota.
- **Konfigurasi Agent (`Builder`):** Mendukung mode `dag` (multi-worker dengan `dependsOn` & `maxConcurrency` default `4`), `single`, dan `supervisor`; pemilihan model `reasoning` (`env:BIFROST_MODEL_LARGE`) dan `fast` (`env:BIFROST_MODEL_SMALL`).
- **Tools & Assets:** 5 core tools bawaan (`parser_berkas`, `web_fetch`, `web_search`, `workspace_file`, `task_list`), `knowledge_search` otomatis untuk dokumen RAG (`.pdf`/`.txt`), upload Skill (`SKILL.md` / `.zip`), serta custom tool `http` (timeout `1000..30000 ms`, secret via `env:NAMA_ENV`) dan `mcp` (timeout `1000..60000 ms`, `Allowed Hosts`, `Tool Allowlist`).
- **Memory & Guardrails:** `memory` (`scope: final`, `lastMessages: 20`, `workingMemory`), `maxStepsPerWorker` (`8`), `timeoutWorkerMs` (`60000`), `timeoutRunMs` (`300000`), serta **Approval (`enabled`, `onReject`)**.
- **Runtime & Public API `/v1`:** Setiap versi yang di-`Publish` menyiapkan schema PostgreSQL runtime dan men-`Deploy` container tersendiri (`/agent/health`). Tersedia API Token `agt_...` (BFF/server-to-server) dengan `GET /v1/agents/:slug/health`, `POST /v1/agents/:slug/run` (SSE), dan `POST /v1/agents/:slug/runs/:runId/approval` (SSE).

### B. `vismed-agent` (Mastra — Code-First Microservice)
Layanan orkestrasi AI TypeScript khusus radiologi (`@mastra/core` `1.83.0`, Node.js `>=22.13`, port `4111`):
- **Dual-Mode Execution:**
  1. `radiologyWorkflow`: DAG deterministik 4 langkah ber-skema Zod (`fetch-dicom-step` → `run-vision-step` → `retrieve-sop-step` → `generate-report-step`).
  2. `agent`: Asisten interaktif dengan `@mastra/memory` terisolasi dan guardrail anti *prompt injection*.
- **Integrasi Spesifik `vismed-PACS`:**
  - `onnx-tool.ts` memanggil `GET /api/decode-dicom/health` dan `POST /api/decode-dicom/onnx-analyze` dengan transformasi `agentResult`, penanganan `domain_mismatch`, dan *smart-switch fallback* ke `mock-onnx.json`.
  - `dicom-tool.ts` dan `dicom-mcp-tools.ts` membungkus `/dicom-mcp/studies` dan `POST /dicom-mcp/tool` dengan guard statis `ALLOWED_DICOM_MCP_TOOLS` (memblokir `switch_dicom_node`, `switch_calling_aet`, `move_series` sebelum HTTP request).
- **RAG & Observability Lokal:** `BifrostGateway` (`ollama/nomic-embed-text` `768` dim), `LibSQLVector` (`data/mastra.db`, auto-recreate index bila dimensi tidak cocok), korpus Markdown PNPK Kemenkes (`pnpk-tb-paru.md`, `pnpk-stroke-akut.md`, `standar-radiologi-toraks.md`, `vismed-clinical-reference.md`), dan `DuckDBStore` (`memoryLimit: '256MB'`, `threads: 1`).

---

## 3. Perbandingan Teknis & Klinis Menyeluruh (12 Dimensi)

| No | Dimensi | Agentic Platform (Control Plane) | Mastra (`vismed-agent`) | Analisis untuk DARSI / VisMed |
| :-: | :--- | :--- | :--- | :--- |
| **1** | **Model Pengembangan** | Deklaratif via UI (`Builder`, `Assets`, `Tools`, `Publish -> Deploy`). | *Code-first* TypeScript penuh (`Mastra`, `Workflow`, `Agent`, `Zod`). | Agentic Platform unggul untuk iterasi cepat tanpa coding; Mastra unggul untuk logika klinis ketat, *type safety*, dan version control Git. |
| **2** | **Integrasi Bifrost LLM** | **Didukung native:** `models.reasoning` (`env:BIFROST_MODEL_LARGE`) dan `models.fast` (`env:BIFROST_MODEL_SMALL`). | **Didukung penuh:** `BifrostGateway extends MastraModelGateway` (`medgemma-1.5-4b-it-q4`, `gemma-4-12b-it-q8`, `nomic-embed-text`) dengan header `x-api-key` & *fail-closed fetch*. | Sama-sama kompatibel dengan Bifrost, namun `vismed-agent` sudah memvalidasi normalisasi URL `/chat/completions` dan perilaku *fail-closed*. |
| **3** | **Eksekusi DAG & Efisiensi Token** | Mode `dag` menjalankan worker berbasis LLM (`Instructions` + `Tools` + `maxStepsPerWorker: 8`) sesuai `dependsOn`. | Langkah 1–3 (`fetchDicom`, `runVision`, `retrieveSop`) adalah **kode murni (0 token LLM)**; LLM MedGemma 4B hanya dipanggil **1x** di langkah akhir. | **Mastra jauh lebih hemat token & lebih cepat** untuk model lokal 4B (`medgemma-1.5-4b-it-q4`) dan lebih kecil risiko salah panggil tool di tengah pipeline. |
| **4** | **Integrasi `vismed-PACS` & Fallback ONNX** | Custom `http` tool (timeout `1000..30000 ms`) dapat memanggil `POST /api/decode-dicom/onnx-analyze`; `onFailure` hanya `continue` atau hentikan. | **Sudah terintegrasi & teruji:** validasi `studyIdSchema` (UID bertitik + blokir `..`), pemetaan `agentResult`, penanganan `domain_mismatch`, dan *smart-switch fallback* ke mock data saat ONNX `502`/offline. | Saat ini di VM, `onnx-vision.service` sedang *crash-looping* (`203/EXEC`). Fallback otomatis di `vismed-agent` menjaga demo dan workflow tetap hidup tanpa error fatal. |
| **5** | **Keamanan MCP & Kebocoran Data (UU PDP)** | Mendukung `Allowed Hosts` & `Tool Allowlist` di MCP, tetapi menyediakan 5 core tools termasuk **`web_search`**, **`web_fetch`**, dan **`workspace_file`**. | **Zero Cloud Telemetry** (`MastraPlatformExporter` dihapus), `SensitiveDataFilter`, `ALLOWED_DICOM_MCP_TOOLS` statis memblokir mutasi PACS, tanpa tool akses internet. | Jika memakai Agentic Platform, developer **wajib** memastikan `web_search` & `web_fetch` tidak pernah dicentang di worker medis agar data pasien tidak keluar ke internet. |
| **6** | **Subsistem RAG Klinis** | **Unggul di UX:** upload langsung **`.pdf`** atau **`.txt`**, auto-indexing (`pending -> processing -> ready`), dan tool `knowledge_search` otomatis. | `MDocument.fromMarkdown` + `LibSQLVector` (`768` dim auto-recreate) + `createVectorQueryTool` + korpus PNPK `.md` siap pakai + CLI `npm run rag:ingest`. | Agentic Platform sangat nyaman jika dokumen SOP rumah sakit berupa PDF langsung; namun mesin embedding di balik tab `Assets` perlu dipastikan memakai Bifrost lokal (bukan cloud). |
| **7** | **Isolasi Memori Antar Pasien** | Mendukung `threadId` + `resource` di API `/v1/agents/:slug/run`, `lastMessages: 20`, `scope: final`, dan `workingMemory`. | `@mastra/memory` di `LibSQLStore` (`data/mastra.db`) dengan isolasi `resourceId` (`studyId`) + `threadId` dan pemisahan tegas *stateless workflow* vs *stateful chat*. | **Keduanya mendukung isolasi per pasien (`resource` / `resourceId`).** Perlu diuji apakah `workingMemory` di Agentic Platform terisolasi per `resource` atau per `threadId`. |
| **8** | **Human-in-the-Loop & Integrasi OHIF** | **Unggul siap pakai:** endpoint SSE `/v1/agents/:slug/run` dengan event `run.suspended` + `POST /runs/:runId/approval`, diamankan API Token `agt_...` (wajib BFF). | REST/SSE Mastra native di port `4111`; logika endpoint approval & token autentikasi untuk OHIF perlu dibuat di Fase 6 / `backend-vismed`. | Karena `agt_...` tidak boleh ditaruh di browser OHIF, pada Agentic Platform panggilan tetap harus lewat BFF (`backend-vismed` port `3000`). |
| **9** | **Observability, Audit Latensi, & Token** | **Unggul visual:** tab `Logs` (live SSE) dan menu `Runs` mencatat status, **latensi per langkah, total token**, dan detail error langsung di UI. | `DuckDBStore` (`mastra.duckdb`) + `MastraStorageExporter` + Mastra Studio lokal. | Untuk kebutuhan data uji kinerja Bab 4 PA (latensi & token per kasus), menu `Runs` di Agentic Platform sangat mempermudah rekapitulasi. |
| **10** | **Kebutuhan Resource VM (`1 vCPU / 3.8 GiB`)** | Setiap `Publish` menyiapkan **schema PostgreSQL** dan setiap `Deploy` menjalankan **container runtime terpisah** per agent (di luar container Control Plane). | **1 proses / 1 container ringan** (`node:22-bookworm-slim`), DB embedded SQLite/LibSQL + DuckDB (`memoryLimit: '256MB'`, `threads: 1`). | **Poin krusial:** VM `vm-pacs` hanya punya `1 vCPU` dan `2.0 GiB available RAM`. Menjalankan PostgreSQL + Control Plane + container per agent di VM yang sama berisiko membebani RAM. |
| **11** | **Manajemen Versi, RBAC, & Tim** | **Unggul penuh:** Multi-tenant, RBAC (`Super Admin`/`Developer`/`User`), riwayat versi snapshot `draft -> Publish -> Deploy`, scoped API token, dan rate limiting (`429`). | Belum ada RBAC atau multi-tenant bawaan; versioning melalui Git (`pengembangan-agent-ver`) dan deployment via Docker. | Jika nanti DARSI dipakai lintas unit/RS dengan banyak developer non-coding, Agentic Platform unggul telak. |
| **12** | **Testing Lokal & Kesiapan Saat Ini** | Uji melalui UI `Playground` setelah container `Deploy` (`Running`); belum terlihat mekanisme *automated unit test* offline di panduan. | **26/26 unit test otomatis (`npm test`) + `npm run typecheck` + `npm run build` lulus offline** tanpa butuh server eksternal aktif. | Untuk reliabilitas rekayasa perangkat lunak & validasi regresif sebelum demo/sidang, `vismed-agent` jauh lebih teruji. |

---

## 4. Temuan Penting Setelah Membaca Panduan Lengkap Agentic Platform

Membaca panduan lengkap menjawab banyak pertanyaan awal dari screenshot dan memperlihatkan **keunggulan nyata** sekaligus **titik gesekan teknis** bila diterapkan ke DARSI:

### A. Keunggulan Nyata Agentic Platform yang Terkonfirmasi
1. **Mendukung Bifrost Secara Native:** Panduan Bagian 3.3 secara eksplisit menyebut default model mengarah ke `bifrost` (`env:BIFROST_MODEL_LARGE` dan `env:BIFROST_MODEL_SMALL`), selaras dengan infrastruktur LLM tim Anda.
2. **Scoped Memory Tersedia di Public API:** Body `POST /v1/agents/:slug/run` menerima `{ "threadId": "...", "resource": "...", "input": ... }`, sehingga isolasi memori per pasien (`resource: studyInstanceUid`) secara konseptual bisa dilakukan.
3. **Human-in-the-Loop (Approval) Terbangun Rapi:** Mekanisme `run.suspended` → `POST /v1/agents/:slug/runs/:runId/approval` sangat cocok dengan prinsip *Human-in-the-Loop* radiolog sebelum laporan dikirim ke DICOM SR (`STOW-RS`).
4. **Pengelolaan Secret di Custom Tool:** Custom `http` tool mendukung `env:NAMA_ENV` untuk header sensitif dan timeout hingga `30000 ms` (cukup untuk `POST /api/decode-dicom/onnx-analyze` yang butuh `25000 ms`).
5. **Dokumentasi API Konsisten:** Memiliki error code standar (`401`, `403`, `404`, `409`, `422`, `429`) dan streaming SSE (`run.started`, `step.started`, `step.completed`, `run.completed`).

### B. Titik Gesekan / Risiko untuk Kasus DARSI
1. **Mode `dag` Tetap Memakai Worker LLM di Setiap Node:** Pada panduan, tiap worker di mode `dag` memiliki `Model (reasoning/fast)` dan `Instructions`. Artinya, langkah mekanis seperti "ambil metadata DICOM" dan "panggil ONNX" berpotensi tetap melewati putaran inferensi LLM (menambah latensi di model 4B dan membuka peluang *tool argument error*), berbeda dengan `radiology-workflow.ts` di Mastra yang mengeksekusi `fetchDicomStep` dan `runVisionStep` murni sebagai fungsi TypeScript deterministik.
2. **Tidak Ada *Smart-Switch Mock Fallback* Otomatis di Tool `http`:** Panduan hanya menyebut opsi `On Failure (continue atau hentikan)` pada worker. Bila `onnx-vision` mengembalikan `502`, worker tidak otomatis beralih ke `mock-onnx.json` tervalidasi seperti pada `onnx-tool.ts`.
3. **Perbedaan Format Korpus & Mekanisme MCP Bridge:**
   - Korpus yang baru disusun di `vismed-agent` berbentuk `.md` (`pnpk-tb-paru.md`, `pnpk-stroke-akut.md`, `standar-radiologi-toraks.md`), sedangkan upload Knowledge Agentic Platform menerima **`.pdf` atau `.txt`**.
   - Untuk PACS, `dicom-gateway` di `vismed-PACS` mengekspos jembatan **HTTP REST** (`/dicom-mcp/*` & `/api/decode-dicom/onnx-analyze`), bukan endpoint MCP SSE/Streamable HTTP remote. Jadi bila dihubungkan ke Agentic Platform, integrasinya lebih cocok lewat **custom `http` tool**, bukan `mcp` server.
4. **Beban Infrastruktur di VM Staging:** Agentic Platform membutuhkan database **PostgreSQL** dan menjalankan **container runtime terpisah per agent** — sementara VM `vm-pacs` saat ini hanya memiliki `1 vCPU` dan `3.8 GiB RAM` yang sudah terpakai ~`1.8 GiB` oleh 5 container PACS dan layanan development.
5. **Risiko Keamanan Core Tools Bawaan:** Adanya `web_search`, `web_fetch`, dan `workspace_file` secara otomatis membuat developer harus ekstra disiplin mematikan akses internet di tiap worker klinis agar mematuhi UU PDP / *Zero Cloud Data Leakage*.

---

## 5. Hal yang Masih Belum Diketahui (Belum Terjawab di Panduan)

Sebelum memutuskan migrasi atau integrasi ke Agentic Platform, masih ada **4 hal teknis** yang harus dikonfirmasi ke tim pembuat platform:

1. **Lokasi Deployment & Akses Jaringan ke PACS:** Apakah server Agentic Platform di-host *on-premise* di jaringan lokal rumah sakit / OpenVPN yang bisa menjangkau `vm-pacs:4000` (`dicom-gateway`), atau di VPS publik terpisah? *(Jika di server publik, PHI/metadata pasien tidak boleh dikirim ke sana.)*
2. **Mesin Embedding di Tab `Assets` (Knowledge RAG):** Apakah proses indexing dokumen `.pdf`/`.txt` di Agentic Platform juga menggunakan **Bifrost lokal (`ollama/nomic-embed-text`)** secara *on-premise*, atau memakai layanan embedding eksternal?
3. **Manajemen `env:NAMA_ENV`:** Siapa yang berhak mengisikan variabel `env:NAMA_ENV` (misal token Bifrost atau kredensial gateway) ke dalam container runtime agent — apakah hanya `Super Admin` atau bisa per tenant oleh `Developer`?
4. **Konsumsi RAM per Container Agent:** Berapa RAM riil yang dibutuhkan 1 container agent yang di-`Deploy` beserta PostgreSQL runtime-nya bila harus hidup berdampingan dengan `vismed-orthanc` + `dicom-gateway` + `onnx-vision`?

---

## 6. Rekomendasi Pilihan untuk Anda

Saya tidak mengeksekusi perubahan apa pun. Pilih salah satu dari **4 opsi** berikut sesuai strategi tim dan jadwal Proyek Akhir Anda:

### Opsi A — Pertahankan `Mastra (vismed-agent)` sebagai Core DARSI *(Rekomendasi Utama untuk Stabilitas & PA)*
- **Kapan dipilih:** Bila prioritas utama adalah sistem radiologi berjalan ringan di VM `3.8 GiB`, deterministik, tahan saat `onnx-vision` belum siap (fallback mock aktif), 100% *on-premise*, dan seluruh kode/arsitektur mudah dipertanggungjawabkan saat sidang PA.
- **Konsekuensi:** Fokus berikutnya tinggal menyelesaikan hardening `vismed-PACS`, uji live dengan `.env` Bifrost dari Rahdansuwa, dan integrasi panel OHIF ke port `4111`.

### Opsi B — Pola *Hybrid* (Agentic Platform sebagai Control Plane/API + `vismed-agent` sebagai Engine Radiologi)
- **Kapan dipilih:** Bila tim ingin memanfaatkan **UI Dashboard, API Token (`agt_...`), `Runs` (audit token/latensi), dan `/approval` SSE** milik Agentic Platform, tetapi tetap menjaga logika deterministik, fallback ONNX, dan isolasi PACS di `vismed-agent`.
- **Cara kerja:** `vismed-agent` tetap berjalan dekat dengan `vismed-PACS`, lalu didaftarkan ke Agentic Platform sebagai **custom `http` tool** (atau dipanggil dari worker). Namun tetap wajib memastikan Agentic Platform berada di jaringan *on-premise*/privat yang sama.

### Opsi C — Uji Coba (*Proof of Concept* Terisolasi) di Agentic Platform
- **Kapan dipilih:** Bila Anda penasaran membandingkan langsung hasil & latensi di `Playground` sebelum mengambil keputusan final, tanpa menghapus `vismed-agent`.
- **Langkah jika dipilih:** Buat 1 agent uji di tenant Anda (`mode: dag` atau `single`), konversi/upload korpus PNPK dalam format `.txt`, matikan `web_search` & `web_fetch`, daftarkan custom `http` tool ke `dicom-gateway` (jika jaringan terhubung), lalu bandingkan hasil menu `Runs` terhadap `vismed-agent`.

### Opsi D — Migrasi Penuh ke `Agentic Platform`
- **Kapan dipilih:** Hanya jika 4 hal di Bagian 5 **terkonfirmasi aman semua** (server on-premise, embedding RAG lokal, bisa menjangkau `dicom-gateway:4000`, RAM server cukup untuk PostgreSQL + container runtime), dan Anda bersedia mengonversi korpus ke `.txt`/`.pdf` serta melepas fallback mock otomatis di level tool `vismed-agent`.
