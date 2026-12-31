# pcb-tracer

基板の写真に配線をなぞって、つながり（ネット）を記録する Web アプリです。リバースエンジニアリングで回路図を起こすための道具です。

- 1 つのプロジェクトに複数の基板。片面・両面・多層（層は自由に増減）
- 表と裏の写真を位置合わせして重ね、切り替えて見比べながら、配線・ビア・ピンを描く
- 写真で見えない区間は「結線」（導通確認・推定）として、ピン・ビアどうしを結ぶ
- 部品（QFP・SOP・DIP・SIP・ヘッダ）を 3 点で置くと全ピンが並び、ネットリスト（CSV）を取り込むと既知のつながりが画面に出る
- Apple Pencil 対応（Pencil で描き、指で移動・拡大・選択）
- GitHub でログイン。プロジェクトは非公開が基本で、GitHub のアカウント名で招待する（内部では GitHub の数値 ID で管理）
- ログインなしで「このブラウザだけ」に保存して使うこともできる

## 構成

| ディレクトリ | 中身 |
|---|---|
| `app/` | 画面（React + Vite + TypeScript）。エディタ本体は `app/src/editor/engine.ts`（写真は CSS の射影変換、配線は canvas） |
| `api/` | API（Cloudflare Workers。画面の静的ファイルも同じ Worker が配信） |
| `shared/` | 画面と API で共有するデータモデルと API の契約 |

保存先は Cloudflare の D1（データ）と R2（写真）。詳しくは [docs/infra.md](docs/infra.md)。

## 画面の開発

```sh
npm ci
npm run dev -w app        # http://localhost:5173 （API なしなら「このブラウザだけで使う」）
npm test                  # shared / api / app のテスト
npm run typecheck
```

## データの取り込み

- **初めて取り込む**: プロジェクト一覧で「取り込み…」、または画面に bundle の JSON と写真（それらの入ったフォルダでもよい）をドラッグ＆ドロップ。進み具合はバーで出る
- **JSON だけで更新する**: プロジェクトの画面で「bundle で更新…」、または JSON をドロップ。ネットは名前、部品は部品番号、ピンは部品番号＋ピン番号（部品の無いものは名前）、写真はファイル名で今のものに対応させ、写真は送り直さない（位置合わせもそのまま）。自動で作った配線・結線・ビア（`auto`）は入れ替え、人が描いたものと、色・タグ・太さは残す（`app/src/data/bundle.ts` の `updateFromBundle`）。「写真の位置合わせも更新」を選ぶと、写真の位置合わせだけは bundle のものにする（取り込みのときの切り抜き・縮小の記録 `crop` を使って当て直す。記録の無い、この機能より前に取り込んだ写真は合わせられないので、取り込み直す）

プロジェクト一覧の「取り込み…」で、`*.bundle.json` と写真ファイルをまとめて選びます（写真は bundle の中の名前で対応づけます）。プロジェクトの「書き出し」で同じ形式の JSON を書き出せます。

## AI・CLI から使う（`pcbt`）

手元の AI（Claude Code など）やスクリプトから、基板の中身を読み、配線・結線・ビア・吹き出しメモを書けます（`cli/pcbt.mjs`。Node 18 以上だけで動く）。

```sh
curl -fsSO https://app.pcb-tracer.workers.dev/pcbt.mjs   # リポジトリがあれば cli/pcbt.mjs
node pcbt.mjs login            # ブラウザが開く。確認コードを見比べて「許可」（権限・プロジェクト・期限はそこで選ぶ）
node pcbt.mjs help
```

- **ログイン**: デバイスコード方式。CLI が `/api/cli/start` で確認コードを受け取り、人がブラウザ（GitHub でログイン済み）で承認すると、CLI の待ち合わせ（`/api/cli/poll`）にそのとき作ったトークンが返る。SSH 先などでは `--no-browser` で URL だけ出す。画面の「AI 連携」で作ったトークンを `pbpaste | node pcbt.mjs login --token` で入れることもできる
- **トークン**: `pct_…`。`~/.config/pcb-tracer/config.json`（0600）に保存。サーバには SHA-256 だけを置く。権限（読み取りだけ／読み書き）・使えるプロジェクト・期限（1〜365 日）を決めて発行し、「AI 連携」でいつでも取り消せる。プロジェクトでの自分の権限を超えない。トークンでは、トークンの発行・メンバーの招待・プロジェクトや基板の削除はできない
- **吹き出しメモ**: `node pcbt.mjs note <p> <b> --at X,Y --text …`（`--ref TP3` でピンなどを指せる）。画面ではツールバーの「メモ」（M）で置け、右の一覧から飛べる。解決・返信ができる
- 書いたものは開いている画面にすぐ出る（同時編集と同じ仕組み）。座標は画面と同じ基板の座標

## API とローカル開発

API は `api/`（Cloudflare Workers、TypeScript）。1 つの Worker が `/api/*`・`/auth/*` を処理し、それ以外は `app/dist` の静的ファイル（SPA）を返す。設定はルートの `wrangler.jsonc`、D1 の表は `migrations/`、D1・R2 そのものは `infra/`（Terraform。plan / apply は GitHub Actions から）。ルートの一覧と入出力は `shared/src/api.ts`、構成と本番の準備は [docs/infra.md](docs/infra.md)。

### 起動

```sh
mise install       # Node.js 22
npm ci
npm run dev        # wrangler dev（:8787、Worker・D1・R2）と Vite（:5173）
# → http://localhost:5173 を開く
```

- Vite が `/api` と `/auth` を wrangler dev へ中継する（`app/vite.config.ts` の `server.proxy`）。画面と API が同一オリジンに見えるので、cookie と CSRF の検査が本番と同じに動く
- 初回に `.dev.vars` を `.dev.vars.example` から作り、ローカルの D1 に migration を流す。D1・R2 の中身は `.wrangler/state/` に残る（消せば空から始まる）
- ログイン: `.dev.vars` の `DEV_AUTH=1` で、`http://localhost:5173/auth/dev-login?login=alice`（`&id=123` で数値 ID も指定できる。`&redirect=/` で戻り先）を開くと GitHub なしでログインできる。招待も GitHub に問い合わせず、アカウント名から固定の偽 ID を作る。`DEV_AUTH` は localhost からの要求でしか効かない
- 本物の GitHub ログインを試すときは、callback URL が `http://localhost:5173/auth/callback` の OAuth App を作り、`.dev.vars` に `GITHUB_CLIENT_ID`・`GITHUB_CLIENT_SECRET` を入れる
- `npm run dev -- --no-app` で Vite を起動しない（別の端末で `npm run dev -w app` を動かすとき）。Vite を別のポートで動かしても proxy は同じ

### テスト

```sh
npm test -w api
```

ハンドラの検査（`api/test/suite.ts`）を in-memory のストアと D1 の両方に流す。D1・R2 は Miniflare（本番と同じ workerd）がテストの中で立てるので、外部のエミュレータは要らない。GitHub ログイン・署名付き写真 URL・CSRF は `api/test/worker.test.ts`。

npm がインストールスクリプトを止める設定で workerd が動かないときは `npm install-scripts approve workerd esbuild` のあと `npm rebuild`。

### Worker の設定（secret / `.dev.vars`）

| 名前 | 必須 | 内容 |
|---|---|---|
| `GITHUB_CLIENT_ID`・`GITHUB_CLIENT_SECRET` | ○ | GitHub OAuth App |
| `SIGNING_KEY` | ○ | OAuth の state と写真 URL の署名鍵（`openssl rand -base64 32`）。開発時は空でよい |
| `GITHUB_TOKEN` | | 招待で GitHub API を引くときのレート制限を上げるトークン（権限なしでよい） |
| `DEV_AUTH` | | `1` で開発用ログイン（`.dev.vars` にだけ書く） |

### 認証の流れ

`GET /auth/login?redirect=<パス>` → GitHub の認可画面（スコープなし）→ `GET /auth/callback` で GitHub の数値 ID・login・アイコンを取り、セッションを作る（cookie `pt_session` は HttpOnly・Secure・SameSite=Lax、30 日。D1 にはトークンの SHA-256 だけを置く）。`POST /auth/logout`（画面のフォーム）で消え、303 で `/` に戻る。`/api/*` は未ログインなら 401 の JSON を返す（リダイレクトしない）。状態を変える `/api/*` は同一オリジン（`Sec-Fetch-Site` か `Origin`）からだけ受ける。

### 写真

画面はアップロード前に基板の範囲を自動で見つけて切り抜き（枠を手で直せる。`app/src/data/crop.ts`・`app/src/pages/CropDialog.tsx`）、WebP に変換する（解像度そのまま、1 MB に収まる品質を 0.9〜0.6 で探す。`app/src/data/compress.ts`）。`upload-url` は `/api/blob/<projectId>/<boardId>/<photoId>?op=put&exp=…&sig=…`（15 分）を返し、ブラウザはそこへ `PUT` する（`Content-Type: image/*`、`Content-Length` 必須、50 MiB まで）。`url` は固定の `/api/blob/<projectId>/<boardId>/<photoId>` を返し、読み出しは要求のたびにセッションとメンバーかどうかを確かめて `Cache-Control: private, max-age=31536000, immutable` と ETag を付ける（写真はキーごとに不変なので、ブラウザは一度しか取りに来ない）。中身は R2 の `pcb-tracer-photos` に置く。
