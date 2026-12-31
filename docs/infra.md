# インフラ構成（Cloudflare）

## 構成

```mermaid
flowchart LR
  B["ブラウザ"]
  subgraph W["Worker pcb-tracer"]
    A["静的ファイル（app/dist、Workers Static Assets）"]
    AUTH["/auth/*（GitHub OAuth・セッション）"]
    API["/api/*（JSON の API）"]
    BLOB["/api/blob/*（写真。PUT は署名付き URL、GET はセッション）"]
  end
  D1[("D1 pcb-tracer<br/>users / sessions / projects / userProjects / boards / entities")]
  R2[("R2 pcb-tracer-photos<br/>{projectId}/{boardId}/{photoId}")]
  GH["github.com / api.github.com"]
  B --> A
  B --> AUTH --> GH
  B --> API --> D1
  B --> BLOB --> R2
  API -- "招待で login → 数値 ID" --> GH
```

- **1 つの Worker** が全部を配る（`wrangler.jsonc`）。`/api/*`・`/auth/*` は Worker が先に受け（`run_worker_first`）、それ以外は `app/dist` の静的ファイル。知らないパスは `index.html`（`not_found_handling = "single-page-application"`）。静的ファイルの配信は Worker を起動しないので、リクエスト数に数えられない
- **認証**: 自前の GitHub OAuth App。スコープなしで公開プロフィール（数値 ID・login・名前・アイコン）だけを読み、GitHub のアクセストークンは保存しない。セッションは乱数のトークンを HttpOnly・Secure・SameSite=Lax の cookie（30 日）に入れ、D1 には SHA-256 だけを置く。状態を変える API は同一オリジン（`Sec-Fetch-Site` / `Origin`）からだけ受ける（CSRF 対策）
- **データ**: D1（SQLite）。表は `migrations/0001_init.sql`。基板ごとの版数（rev）で差分同期し、変更 1 回（99 件ごと）を `db.batch()`（1 つの SQL transaction）で書く。同時に書いた人どうしの rev が重ならないよう、版数の行の etag を条件にする（`api/src/lib/store/d1.ts`・`api/src/lib/entities.ts`）
- **写真**: R2。画面はアップロード前に基板の範囲を切り抜き（自動で見つけた枠を人が直す。取り込みでは自動のみ）、WebP に変換する（解像度はそのまま。1 MB に収まるいちばん高い品質を 0.9〜0.6 の範囲で探す。非対応なら JPEG 0.92）。PF 表示器の写真 33 枚で 191 MB → 25 MB、1 枚の最大 0.99 MB。切り抜くと同じ 1 MB でも基板に使える画質が上がる。品質 0.6 でも、2 倍に拡大して 0.5 mm ピッチの QFP の足や細い平行配線が 1 本ずつ見分けられることを確かめた
  - 書き込み: Worker が署名した同一オリジンの URL（`/api/blob/<key>?op=put&exp=&sig=`、HMAC-SHA256、15 分）へ PUT。`image/*` と `Content-Length`（50 MiB まで）を検査する
  - 読み出し: 固定の URL（`/api/blob/<key>`）。要求のたびにセッションとメンバーかどうかを確かめ、`Cache-Control: private, max-age=31536000, immutable` と ETag を付けて返す。写真はキー（photoId）ごとに不変なので、ブラウザは一度取れば二度と取りに来ない。期限付きの署名 URL にしないのは、期限が変わるたびに URL が変わってキャッシュが外れるため。メンバーから外した人は次の要求から 404 になる（そのブラウザのキャッシュに残った分は消せない）
  - R2 の S3 互換の presigned URL を使わないのは、R2 の API トークンを Worker に持たせずに済み、別オリジンの CORS も要らないため
- **掃除**: 期限切れのセッションを 1 日 1 回（cron、日本時間 3:00）消す。基板・プロジェクトの削除で、その R2 の写真も消す

## 無料枠と、それを超えたとき

2026 年時点の公開情報の目安（細部は Cloudflare のドキュメントで確認すること）。

| サービス | 無料枠（Workers Free） | 効いてくる場面 |
|---|---|---|
| Workers | 10 万リクエスト/日、CPU 10 ms/リクエスト、リクエスト本文 100 MB | 画面の操作 1 回で API 1〜数回。静的ファイルは数えない。写真の PUT / GET は 1 枚 1 リクエスト |
| D1 | 保存 5 GB（1 DB あたり 500 MB）、読み出し 500 万行/日、書き込み 10 万行/日 | 書き込みは entity 1 件 = 1 行。大きな基板を一度に取り込むと数千行 |
| R2 | 保存 10 GB/月、Class A（書き込み・一覧）100 万回/月、Class B（読み出し）1,000 万回/月、転送量は無料 | WebP 変換後の写真は 1 枚 1 MB 未満なので、10 GB で 1 万枚以上。読み出しはブラウザのキャッシュが効くので、1 人 1 枚あたり 1 回 |

超えたとき:

- **Workers / D1（Free）**: その日の残りは要求がエラーになる（課金はされない）。翌日 0 時（UTC）に戻る。常に超えるようなら Workers Paid（月 $5。1,000 万リクエスト/月、D1 の読み出し 250 億行・書き込み 5,000 万行・保存 5 GB を含む）にする。Paid は CPU の上限も 30 秒になる
- **R2**: 無料枠を超えた分が課金される（保存 $0.015/GB・月、Class A $4.50/100 万回、Class B $0.36/100 万回）。R2 を有効にするには支払い方法の登録が要る
- **CPU 10 ms**: 1 回の変更で数百件の entity を送ると、JSON の検査で 10 ms を超えてエラー（1102）になりうる。画面は変更を小分け（数十〜100 件）にして送る

### 月額の概算

個人と数人の共同作業なら **0 円**（すべて無料枠の中）。写真はアップロード前に 1 枚 1 MB 未満の WebP にするので、元の JPEG の 1/4〜1/8 ほど（上の実測では 191 MB → 26 MB）。R2 の無料枠 10 GB に 1 万枚以上入る。超えた分は 10 GB ごとに約 $0.15/月（20〜30 円）。

## 初めてのデプロイ

前提: Cloudflare のアカウント、GitHub のアカウント、このリポジトリを手元に `npm ci` 済み。

### 1. GitHub OAuth App を作る

GitHub → Settings → Developer settings → OAuth Apps → New OAuth App。

| 項目 | 値 |
|---|---|
| Application name | pcb-tracer |
| Homepage URL | `https://pcb-tracer.<あなたのサブドメイン>.workers.dev`（カスタムドメインを使うならそれ） |
| Authorization callback URL | 上と同じオリジン + `/auth/callback` |

作ったら Client ID を控え、Generate a new client secret で secret を作って控える。
workers.dev のサブドメインが分からないうちは仮の値で作り、手順 6 の後で直してよい。

### 2. Cloudflare にログインする（手元）

```sh
npx wrangler login
```

### 3. D1 と R2 を作る

```sh
npx wrangler d1 create pcb-tracer
# 表示された database_id を wrangler.jsonc の d1_databases[0].database_id に書く（TODO の行）
npx wrangler r2 bucket create pcb-tracer-photos
```

R2 を初めて使うときは、ダッシュボードで R2 を有効にする（支払い方法の登録が要る。無料枠の中なら請求はない）。

### 4. secret を入れる

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
openssl rand -base64 32 | npx wrangler secret put SIGNING_KEY
# 任意: 招待で GitHub API の上限（60 回/時）を超えそうなら、権限なしの fine-grained PAT
npx wrangler secret put GITHUB_TOKEN
```

Worker がまだ無いと `secret put` は Worker を作るか聞いてくるので、作ってよい。

### 5. 表を作る

```sh
npx wrangler d1 migrations apply DB --remote
```

### 6. デプロイする

```sh
npm run deploy     # ビルド → migration → wrangler deploy
```

表示された `https://pcb-tracer.<サブドメイン>.workers.dev` を開き、GitHub でログインできることを確かめる。OAuth App の URL を仮にしていたら、ここで直す。

### 7. GitHub Actions からデプロイする（任意）

`.github/workflows/deploy.yml` が main への push（と手動実行）でテスト → ビルド → migration → デプロイを行う。

1. Cloudflare のダッシュボード → My Profile → API Tokens → Create Token →「Edit Cloudflare Workers」テンプレートに、権限「Account / D1 / Edit」を足して作る
2. GitHub のリポジトリ → Settings → Environments に `production` を作り、secret に `CLOUDFLARE_API_TOKEN`（上のトークン）と `CLOUDFLARE_ACCOUNT_ID`（ダッシュボードの右側に出るアカウント ID）を入れる

Worker の secret（手順 4）は Cloudflare 側に残るので、Actions に入れる必要はない。
Actions を使わないなら、`deploy.yml` を消すか、main への push で失敗するのを無視する。

### 8. カスタムドメイン（任意）

ドメインを Cloudflare に置いているなら、`wrangler.jsonc` に

```jsonc
"routes": [{ "pattern": "pcb.example.com", "custom_domain": true }]
```

を足してデプロイする。OAuth App の Homepage URL と callback URL も新しいドメインに直す。workers.dev を止めるなら `"workers_dev": false`。

## 運用

- **migration**: 表を変えるときは `migrations/0002_….sql` を足す（適用済みのファイルは書き換えない）。デプロイは migration → Worker の順なので、migration は古い Worker でも動く形（表・列・索引の追加）にする。列を消すのは、それを使わない Worker を出した後の別の migration で
- **バックアップ**: D1 は Time Travel で過去の任意の時点に戻せる（Free は 7 日、Paid は 30 日。`npx wrangler d1 time-travel restore`）。手元に取るなら `npx wrangler d1 export pcb-tracer --remote --output backup.sql`。R2 の写真は削除すると戻せない
- **ログ**: `npx wrangler tail`、またはダッシュボードの Workers Logs（`observability.enabled`）
- **鍵の入れ替え**: `GITHUB_CLIENT_SECRET` は GitHub で新しい secret を作り `wrangler secret put` で入れてから古いものを消す。`SIGNING_KEY` は入れ替えた時点で、発行済みの写真の書き込み用 URL（最長 15 分）とログイン途中の state が無効になる（セッションと写真の読み出し URL は影響を受けない）
