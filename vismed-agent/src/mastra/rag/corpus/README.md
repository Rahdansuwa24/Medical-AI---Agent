# Korpus Referensi Klinis & SOP RAG (`vismed-agent`)

Direktori ini menyimpan **8 file korpus klinis terkurasi** (aktif & *upcoming*) berbasis Markdown (`.md`) yang disarikan dari dokumen PDF resmi (KMK PNPK Kemenkes RI, WHO, BTS, ESC, ACR TI-RADS, ESGE). PDF mentah disimpan terpisah di folder riset `research-references/` (ter-ignore Git).

## Daftar Dokumen Korpus (1 File = 1 Domain/Modalitas)
1. `pnpk-tb-paru.md` (`DX, CR` | `CHEST`) — PNPK TB Kemenkes (`HK.01.07/MENKES/755/2019`) + WHO Chest Radiography (`2016`) & WHO Module 2 Screening / CAD (`2021`).
2. `standar-radiologi-toraks.md` (`DX, CR` | `CHEST`) — BTS Guideline for Pleural Disease (`Thorax` 2023) + standar ekspertise radiologi toraks VisMed.
3. `pnpk-stroke-akut.md` (`CT` | `HEAD`) — PNPK Tata Laksana Stroke Kemenkes (`HK.01.07/MENKES/304/2026`).
4. `ct-chest-nodule-kanker.md` (`CT` | `CHEST`) — PNPK Kanker Paru Kemenkes (`HK.01.07/MENKES/1438/2023`) + ESC Acute Pulmonary Embolism (`2019`).
5. `pedoman-ecg-acs.md` (`ECG, EKG` | `HEART`) — ESC Acute Coronary Syndromes (`2023`).
6. `pedoman-mammografi-birads.md` (`MG, US` | `BREAST`) — PNPK Kanker Payudara Kemenkes (`HK.01.07/MENKES/657/2026`, tabel BI-RADS 0–6).
7. `pedoman-usg-tirads.md` (`US` | `THYROID`) — ACR TI-RADS White Paper (`Tessler et al., 2017`).
8. `pedoman-endoskopi-gi.md` (`ES` | `COLON`) — ESGE Guideline Colorectal Polypectomy & EMR Update (`2024`).

## Format Metadata Wajib
Setiap file korpus wajib menyertakan baris metadata berikut pada header agar `document-rag.ts` dapat memfilter hasil berdasarkan modalitas/area tubuh:

```markdown
**Sumber Acuan:** <Nama Resmi>
**Referensi Resmi:** <Nomor KMK / DOI / ISBN>
**Modalitas:** <DX, CR | CT | ECG, EKG | MG, US | US | ES>
**Area Tubuh:** <CHEST | HEAD | HEART | BREAST | THYROID | COLON>
```

Setelah memperbarui korpus dan mengisi `.env` Bifrost (`ollama/nomic-embed-text`), jalankan `npm run rag:ingest`.
