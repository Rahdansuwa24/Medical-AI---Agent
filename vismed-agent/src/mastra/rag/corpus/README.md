# Korpus Jurnal Medis Internal & Pedoman Klinis (VisMed RAG)

Folder ini adalah lokasi penyimpanan dokumen sumber pengetahuan untuk `medical_journal_index` pada `LibSQLVector` (`data/mastra.db`).

## Cara Menambahkan Jurnal Medis Internal / SOP Baru
1. Konversi jurnal medis PDF atau pedoman klinis Anda menjadi berkas teks `.md` atau `.txt` lalu simpan di dalam folder ini (`src/mastra/rag/corpus/`).
2. *(Opsional)* Tambahkan blok *frontmatter* di bagian paling atas file agar sitasi terekam rapi di laporan MedGemma:
   ```markdown
   ---
   title: Judul Jurnal atau Pedoman Klinis
   citation: Nama Penulis / Tahun / Nomor Dokumen Internal
   modality: DX
   conditionTag: TUBERCULOSIS
   ---
   ```
3. Jalankan perintah indeks ulang dari root `vismed-agent`:
   ```powershell
   npm run rag:ingest
   ```
   Perintah ini bersifat **idempoten** (dokumen yang diperbarui akan otomatis menggantikan *chunk* lamanya tanpa duplikasi).
