# Codex Authentication & Caller Architecture (Solver.me)

Dokumen ini menjelaskan perbedaan implementasi OAuth hosted di **Solver.me** dibandingkan alur loopback Codex/9Router, serta kontrak modular di bawah `lib/codex/`.

## 1. Perbandingan Referensi (`9router` / `openai/codex`) vs Solver.me (Vercel + Supabase)

| Aspek | Referensi Lokal (`openai/codex` / `decolua/9router`) | Solver.me (`Vercel` + `Supabase`) |
| --- | --- | --- |
| **OAuth Flow** | Authorization Code + PKCE (`S256`) | Authorization Code + PKCE (`S256`) + `state` + `nonce` + verifikasi JWKS `id_token` (`RS256`) |
| **Client Identity** | Client lokal/CLI | Hanya `OPENAI_CODEX_CLIENT_ID` (`oaiapp_*`) yang diterbitkan OpenAI untuk Solver.me. Tidak pernah meniru client ID aplikasi lain |
| **Callback & Redirect URI** | Loopback lokal (`http://localhost:1455/auth/callback`) atau tempel manual URL callback (`9router` issue #153) | **Terpisah dari `APP_ORIGIN`**: `CODEX_AUTH_MODE=hosted` (callback HTTPS same-origin otomatis + fallback tempel manual) dan `CODEX_AUTH_MODE=manual` (`APP_ORIGIN` terpisah dari `OPENAI_CODEX_REDIRECT_URI` HTTPS terdaftar). Mode `loopback` ditolak eksplisit dengan `OAUTH_PROFILE_RESTRICTED` |
| **Manual Callback Safety** | Parsing URL di UI/backend lokal | Server **tidak pernah** melakukan fetch ke URL callback dari pengguna; URL hanya di-parse lokal dengan `URL.parse()` dan diverifikasi terhadap transaksi asli di Supabase |
| **Pending OAuth State** | Memori proses lokal | Persisten terenkripsi AES-256-GCM di Supabase (`chat_codex_pending`), terikat ke `owner` + `sessionDigest`, kedaluwarsa 10 menit, dan single-use atomik |
| **Credential Store & Refresh** | `~/.codex/auth.json` / DB lokal | Terenkripsi AES-256-GCM di Supabase (`chat_codex_connection`) dengan lease/claim transaksional atomik, coalescing request refresh paralel, dan reactive single-retry refresh pada upstream HTTP 401 |
| **Model & Capability Discovery** | Katalog khusus Codex atau daftar statis | `GET https://api.openai.com/v1/models` mendukung format `{ models: [...] }` (Codex) maupun `{ data: [...] }` (OpenAI API) + ekstraksi `reasoning` efforts **hanya dari metadata eksplisit provider** (tanpa menebak dari nama model) |
| **Inference & Streaming** | Proxy multi-provider `/v1/*` | Langsung ke `POST https://api.openai.com/v1/responses` (`store: false`, `stream: true`), normalisasi SSE dengan preservasi respons parsial (`response.incomplete` / `STREAM_INTERRUPTED`). Seluruh `/v1/*` lama dihapus |

## 2. Pemisahan Modul (`lib/codex/`)

Engine provider tidak bergantung pada tabel percakapan (`chat_threads`, `chat_messages`):

- `lib/codex/config.mjs`: validasi profil OAuth (`hosted` / `manual` / penolakan eksplisit `loopback`), pemisahan `APP_ORIGIN` dan `OPENAI_CODEX_REDIRECT_URI`.
- `lib/codex/errors.mjs`: klasifikasi error provider & status HTTP tanpa membocorkan pesan/secret mentah.
- `lib/codex/credentials.mjs`: enkripsi AES-256-GCM dengan AAD binding (`client_id + owner + type`), transaksi pending single-use, refresh transaksional ber-lease, dan revokasi token.
- `lib/codex/models.mjs`: normalisasi katalog model & deteksi kapabilitas reasoning effort.
- `lib/codex/request.mjs`: konstruksi payload Responses API (`model`, `input`, `store: false`, `stream: true`, `instructions`, `reasoning.effort`).
- `lib/codex/stream.mjs`: normalisasi event SSE upstream (`response.output_text.delta`, `response.output_text.done`, `response.completed`, `response.incomplete`, `response.failed`).
- `lib/codex/caller.mjs`: orkestrasi katalog model (cache per token) dan streaming inference.
- `lib/codex-oauth.mjs`: fasad OAuth (`start`, `finish`, `models`, `stream`, `disconnect`) termasuk reactive single-retry refresh pada HTTP 401.
- `lib/codex-diagnostics.mjs`: diagnostik independen 12 langkah (`owner`, `supabase`, `oauth`, `authorization`, `callback`, `exchange`, `token`, `refresh`, `models`, `inference`, `streaming`, `persistence`). Status `ready` tidak pernah dilaporkan hanya dari kredensial tersimpan.
