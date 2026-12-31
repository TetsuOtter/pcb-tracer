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
- **同時編集**: 基板ごとに Durable Object（`BoardRoom`。無料プランで使える SQLite 版）を 1 つ作り、その基板を開いている端末と WebSocket でつなぐ（`api/src/live.ts`）。データは D1 のままで、部屋は「rev が進んだ」ことと開いている端末の一覧を配るだけ。受け取った端末が差分（`?since=`）を取り直す。WebSocket は Hibernation API で受け、端末の ping は部屋を起こさずに返すので、黙っている間は実行時間がかからない。保存した画面は `X-Client-Id` を付けて送り、自分の保存の知らせは無視する。知らせが届かなくても、画面は 30 秒ごと（つながっていなければ 5 秒ごと）に取りに行く。WebSocket は Origin が同じページからだけ受ける。Durable Object は `wrangler.jsonc` の `durable_objects` と `migrations` で作る（Terraform では管理しない）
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

資源（D1・R2）は Terraform（`infra/`）、プログラムと D1 の表は Wrangler が受け持つ。どちらも GitHub Actions から実行し、手元では Cloudflare を変える操作をしない（`wrangler login` も要らない）。

| ジョブ | ワークフロー | environment | いつ |
|---|---|---|---|
| `terraform plan`：差分を PR のコメントと Job summary に出す（更新のたびに書き換え） | `infra.yml` | `infra-plan` | `infra/`・ワークフロー・`mise.toml` を変える PR（フォークからは走らない） |
| `infra-plan`：plan を作り Job summary に出す | `deploy.yml` | `infra-plan`（読み取り専用の鍵） | main への push・手動実行 |
| `infra-apply`：その plan だけを apply | `deploy.yml` | `infra-apply`（承認が要る。main だけ） | plan に変更があったとき |
| `deploy`：テスト → ビルド → migration → `wrangler deploy` | `deploy.yml` | `production`（承認が要る。main だけ） | plan に変更が無かったとき、または apply の後 |

承認する人は、実行画面の Job summary で plan を見てから `infra-apply` を承認する（Review deployments）。拒否すればデプロイもしない。`deploy` も毎回承認を待つ（`infra/` に変更が無ければ承認は 1 回、あれば 2 回）。承認した plan の後に状態が変わっていたら、apply は「古い plan」として失敗する（もう一度流して plan を作り直す）。

鍵は environment ごとに分け、ジョブに要るものだけを渡す。

| environment | Cloudflare の API トークン | Terraform の状態（R2） | ほか |
|---|---|---|---|
| `infra-plan` | 読み取り専用 | 読み取り専用（R2 のトークン） | — |
| `infra-apply` | D1・R2 の書き込み | 読み書き（R2 のトークン） | — |
| `production` | Worker のデプロイ・D1 の migration | — | Worker の秘密の値 |

### 1. GitHub OAuth App を作る

GitHub → Settings → Developer settings → OAuth Apps → New OAuth App。

| 項目 | 値 |
|---|---|
| Application name | pcb-tracer |
| Homepage URL | `https://app.<アカウントのサブドメイン>.workers.dev`（`app` は `wrangler.jsonc` の `name`。本番は `https://app.pcb-tracer.workers.dev`。カスタムドメインを使うならそれ） |
| Authorization callback URL | 上と同じオリジン + `/auth/callback` |

作ったら Client ID を控え、Generate a new client secret で secret を作って控える。
workers.dev のサブドメインが分からないうちは仮の値で作り、手順 5 の後で直してよい。

### 2. R2 を有効にし、Terraform の状態用のバケットを作る（ダッシュボード）

1. R2 を初めて使うときは有効にする（支払い方法の登録が要る。無料枠の中なら請求はない）
2. R2 → Create bucket で `pcb-tracer-tfstate` を作る（Location は Asia-Pacific）。Terraform の状態を置くだけのバケットで、Terraform 自身は管理しない
3. R2 → Overview → Account Details の API Tokens の Manage → Create Account API token で、対象を `pcb-tracer-tfstate` だけにしたトークンを 2 つ作り、それぞれ Access Key ID と Secret Access Key を控える（Token value は使わない）
   - plan 用：権限「Object Read only」（plan はロックを取らない）
   - apply 用：権限「Object Read & Write」

Cloudflare の API トークン（手順 3）から S3 互換の鍵を計算する方法（ID と値の SHA-256）は、ダッシュボードで作ったトークンで試したところ 403 になったので使わない（資料の説明は API で作ったトークンについてのもの）。

### 3. Cloudflare の API トークンを作る（ダッシュボード）

My Profile → API Tokens → Create Token → Create Custom Token で 3 つ作る。Account は自分のものだけにする。

| 権限 | plan 用 | apply 用 | デプロイ用 |
|---|---|---|---|
| Account / Workers Scripts | — | — | Edit |
| Account / D1 | Read | Edit | Edit（migration） |
| Account / Workers R2 Storage | Read | Edit | — |
| Account / Account Settings | Read | Read | Read |

カスタムドメインを使うなら、デプロイ用に Zone / Workers Routes / Edit も足す。

### 4. GitHub の environment に入れる

environment（リポジトリ → Settings → Environments）はもう作ってある。

- `infra-plan`：保護なし（PR の plan でも使う。フォークからの PR には secret は渡らない）
- `infra-apply`：Required reviewers（リポジトリの持ち主）、Deployment branches は main だけ
- `production`：Required reviewers（リポジトリの持ち主）、Deployment branches は main だけ（承認なしにはデプロイしない）

値は `scripts/set-secrets.sh` で入れる（自分の端末で実行する。入力は画面に出ず、gh へは標準入力で渡す）。

```sh
scripts/set-secrets.sh            # 足りないものだけ、作る操作（トークン 1 つなど）ごとに聞く。入力欄で ? を入れると作り方を出す
scripts/set-secrets.sh --check    # 何が入っているかの一覧（値は表示しない）
scripts/set-secrets.sh --guide    # 全部の作り方を出すだけ
scripts/set-secrets.sh --all      # 入れ済みのものも聞き直す（鍵の入れ替え。空のまま Enter で飛ばす）
scripts/set-secrets.sh --step r2_read,r2_rw   # 指定した手順だけ聞き直す
```

一覧は次の通り。

| Secret | `infra-plan` | `infra-apply` | `production` |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` | plan 用 | apply 用 | デプロイ用 |
| `CLOUDFLARE_ACCOUNT_ID` | アカウント ID | アカウント ID | アカウント ID |
| `TFSTATE_R2_ACCESS_KEY_ID` | 手順 2 の plan 用 | 手順 2 の apply 用 | — |
| `TFSTATE_R2_SECRET_ACCESS_KEY` | 手順 2 の plan 用 | 手順 2 の apply 用 | — |
| `OAUTH_GITHUB_CLIENT_ID` | — | — | 手順 1 の Client ID |
| `OAUTH_GITHUB_CLIENT_SECRET` | — | — | 手順 1 の client secret |
| `SIGNING_KEY` | — | — | `openssl rand -base64 32`（入れ済み） |
| `INVITE_GITHUB_TOKEN` | — | — | 任意。招待で GitHub API の上限（60 回/時）を超えそうなら、権限なしの fine-grained PAT |

アカウント ID はダッシュボードの右側に出る。GitHub は `GITHUB_` で始まる secret 名を使えないので、OAuth App の値は `OAUTH_` を付けて入れる。`deploy.yml` が Worker の `GITHUB_CLIENT_ID` などに付け替えて `wrangler deploy --secrets-file` で渡す（渡した値は Cloudflare 側に残り、ファイルは runner からすぐ消す）。

### 5. デプロイする

main に push する。初回は plan に D1 と写真のバケットの作成が出るので、Job summary を確かめて `infra-apply` を承認する。続けて `deploy` が走る。

初回の apply は、D1 `pcb-tracer` と写真のバケット `pcb-tracer-photos` を作る。D1 の ID はコミットしない：`deploy` が名前から Cloudflare の API で引き、その場で `wrangler.jsonc` の `database_id` を書き換えてから migration とデプロイを行う（コミットされている値はローカル開発用の仮の値）。D1 と写真のバケットは `prevent_destroy` なので、Terraform からは消せない（消すなら設定から外してから）。

ログに出る `https://app.<サブドメイン>.workers.dev` を開き、GitHub でログインできることを確かめる。OAuth App の URL を仮にしていたら、ここで直す。

### 6. 手元で infra/ を変えるとき

```sh
mise install                                   # terraform も入る
terraform -chdir=infra init -backend=false     # 状態には触れない
terraform -chdir=infra fmt && terraform -chdir=infra validate
```

plan は PR を出すと `infra.yml` が出す。provider の版を上げたら `terraform -chdir=infra providers lock -platform=linux_amd64 -platform=darwin_arm64` で `.terraform.lock.hcl` を更新してコミットする。

### 7. カスタムドメイン（任意）

ドメインを Cloudflare に置いているなら、`wrangler.jsonc` に

```jsonc
"routes": [{ "pattern": "pcb.example.com", "custom_domain": true }]
```

を足して main に push する。OAuth App の Homepage URL と callback URL も新しいドメインに直す。workers.dev を止めるなら `"workers_dev": false`。

## 運用

- **migration**: 表を変えるときは `migrations/0002_….sql` を足す（適用済みのファイルは書き換えない）。デプロイは migration → Worker の順なので、migration は古い Worker でも動く形（表・列・索引の追加）にする。列を消すのは、それを使わない Worker を出した後の別の migration で
- **バックアップ**: D1 は Time Travel で過去の任意の時点に戻せる（Free は 7 日、Paid は 30 日。`npx wrangler d1 time-travel restore`）。手元に取るなら `npx wrangler d1 export pcb-tracer --remote --output backup.sql`。R2 の写真は削除すると戻せない
- **ログ**: `npx wrangler tail`、またはダッシュボードの Workers Logs（`observability.enabled`）
- **鍵の入れ替え**: `GITHUB_CLIENT_SECRET` は GitHub で新しい secret を作り、production environment の `OAUTH_GITHUB_CLIENT_SECRET` を差し替えて Deploy を流してから古いものを消す。`SIGNING_KEY` は入れ替えた時点で、発行済みの写真の書き込み用 URL（最長 15 分）とログイン途中の state が無効になる（セッションと写真の読み出し URL は影響を受けない）
