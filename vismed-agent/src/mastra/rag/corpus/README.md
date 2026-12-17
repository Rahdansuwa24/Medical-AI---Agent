# Korpus Referensi Klinis & SOP RAG (`vismed-agent`)

Direktori ini menyimpan dokumen klinis berbasis Markdown (`.md`) yang diindeks secara lokal oleh subsistem RAG (`src/mastra/rag/document-rag.ts`) ke dalam `LibSQLVector` (`data/mastra.db`, index `clinical_sop_docs`, dimensi `768` menggunakan model `ollama/nomic-embed-text`).

## Aturan Penambahan Dokumen Baru
1. Gunakan format Markdown dengan heading yang jelas (`#`, `##`, `###`) agar pemotongan semantik (*chunking*) menjaga batas topik klinis.
2. Cantumkan identitas sumber resmi di bagian atas dokumen (misalnya PNPK Kemenkes RI, PERDOSNI, PDSRI, atau SOP RS).
3. Jangan pernah menyimpan data pasien / Protected Health Information (PHI) di dalam folder ini.
4. File `README.md` diabaikan oleh pipeline ingesti.
5. Setelah menambah atau memperbarui dokumen `.md`, jalankan:

```bash
npm run rag:ingest
```
