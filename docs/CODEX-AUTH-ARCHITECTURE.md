# Codex Authentication & Caller Architecture (Solver.me)

Solver.me memakai PKCE, penyimpanan Supabase, dan caller sesuai profil OAuth yang dipilih.

## 1. Perbandingan Referensi (`9router` / `openai/codex`) vs Solver.me (Vercel + Supabase)

| Aspek | Referensi Lokal (`openai/codex` / `decolua/9router`) | Solver.me (`Vercel` + `Supabase`) |
| --- | --- | --- |
| **OAuth Flow** | Authorization Code + PKCE (`S256`) | PKCE, `state`, dan verifikasi JWKS `id_token` (`RS256`). Profil HTTPS juga memvalidasi `nonce`. |
| **Client Identity** | Client lokal/CLI | Profil loopback memakai client publik Codex CLI. Profil HTTPS memakai client `oaiapp_*` terdaftar. |
| **Callback & Redirect URI** | Loopback lokal (`http://localhost:1455/auth/callback`) atau tempel manual URL callback (`9router` issue #153) | `loopback` menerima URL localhost melalui dialog. `hosted` menyelesaikan callback HTTPS secara otomatis. `manual` menerima URL HTTPS terdaftar melalui dialog. |
| **Manual Callback Safety** | Parsing URL di UI/backend lokal | Server **tidak pernah** melakukan fetch ke URL callback dari pengguna; URL hanya di-parse lokal dengan `URL.parse()` dan diverifikasi terhadap transaksi asli di Supabase |
| **Pending OAuth State** | Memori proses lokal | Persisten terenkripsi AES-256-GCM di Supabase (`chat_codex_pending`), terikat ke `owner` + `sessionDigest`, kedaluwarsa 10 menit, dan single-use atomik |
| **Credential Store & Refresh** | `~/.codex/auth.json` / DB lokal | Terenkripsi AES-256-GCM di Supabase (`chat_codex_connection`) dengan lease/claim transaksional atomik, coalescing request refresh paralel, dan reactive single-retry refresh pada upstream HTTP 401 |
| **Model & Capability Discovery** | Katalog khusus Codex atau daftar statis | Profil loopback memuat katalog Codex dari akun ChatGPT. Profil HTTPS memakai `api.openai.com/v1/models`. Pilihan reasoning berasal dari metadata katalog. |
| **Inference & Streaming** | Proxy multi-provider `/v1/*` | `/api/chat/*` memakai Responses Codex untuk loopback atau Responses OpenAI untuk profil HTTPS. Keduanya memakai `store: false`, streaming SSE, dan preservasi respons parsial. |

## 2. Pemisahan Modul (`lib/codex/`)

Engine provider tidak bergantung pada tabel percakapan (`chat_threads`, `chat_messages`):

- `lib/codex/config.mjs`: konfigurasi profil OAuth dan origin aplikasi.
- `lib/codex/errors.mjs`: klasifikasi error provider & status HTTP tanpa membocorkan pesan/secret mentah.
- `lib/codex/credentials.mjs`: enkripsi AES-256-GCM dengan AAD binding (`client_id + owner + type`), transaksi pending single-use, refresh transaksional ber-lease, dan revokasi token.
- `lib/codex/models.mjs`: normalisasi katalog model & deteksi kapabilitas reasoning effort.
- `lib/codex/request.mjs`: konstruksi payload Responses API (`model`, `input`, `store: false`, `stream: true`, `instructions`, `reasoning.effort`).
- `lib/codex/stream.mjs`: normalisasi event SSE upstream (`response.output_text.delta`, `response.output_text.done`, `response.completed`, `response.incomplete`, `response.failed`).
- `lib/codex/caller.mjs`: orkestrasi katalog model (cache per token) dan streaming inference.
- `lib/codex-oauth.mjs`: fasad OAuth (`start`, `finish`, `models`, `stream`, `disconnect`) termasuk reactive single-retry refresh pada HTTP 401.
- `lib/codex-diagnostics.mjs`: diagnostik independen 12 langkah (`owner`, `supabase`, `oauth`, `authorization`, `callback`, `exchange`, `token`, `refresh`, `models`, `inference`, `streaming`, `persistence`). Status `ready` tidak pernah dilaporkan hanya dari kredensial tersimpan.
