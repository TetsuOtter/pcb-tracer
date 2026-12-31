#!/usr/bin/env bash
# shellcheck disable=SC2034 # title_*・guide_*・fields_* は get() で名前から引く
# GitHub の environment（infra-plan / infra-apply / production）に、デプロイに要る secret を入れる。
# 作る操作（トークン 1 つなど）ごとに進む。1 つの操作で出る値はまとめて聞き、同じ値は全部の入れ先に入れる。
# 値は画面に出さずに読み（read -s）、gh へは標準入力で渡す（コマンドラインやファイルに残さない）。
#
#   scripts/set-secrets.sh            足りないものだけ聞く（入力欄で ? を入れると、その値の作り方を出す）
#   scripts/set-secrets.sh --all      入れ済みのものも聞き直す（鍵の入れ替え。空のまま Enter で飛ばす）
#   scripts/set-secrets.sh --check    何が入っているかの一覧（値は GitHub からも読めない）
#   scripts/set-secrets.sh --guide    全部の作り方を出す（何も入れない）
#
# 対話が要るので、自分の端末で実行する。
set -euo pipefail

REPO="${REPO:-TetsuOtter/pcb-tracer}"
ENVS=(infra-plan infra-apply production)

# ---- 手順の定義 ---------------------------------------------------------------
# STEPS: 手順の ID（この順に進む）
# title_<ID>: 何を作るか / guide_<ID>: 作り方（? か --guide のときだけ出す）
# fields_<ID>: その操作で出る値。1 行に「聞き方|入れ先（environment/名前 を空白区切り）|確かめ方」
#   確かめ方が s3id / s3secret の行は聞かずに、直前のトークンから計算する（R2 の S3 互換 API の鍵）:
#   Access Key ID = トークンの ID（Cloudflare の verify API で引く）、Secret Access Key = トークンの値の SHA-256
#   （https://developers.cloudflare.com/r2/api/tokens/ の「Get S3 API credentials from an API token」）。
STEPS=(account cf_plan cf_apply cf_deploy oauth signing invite)
OPTIONAL=invite

title_account='Cloudflare のアカウント ID'
guide_account='ダッシュボードのアカウントのトップ画面の右側（Account ID）。32 桁の 16 進。秘密の値ではない。'
fields_account='アカウント ID|infra-plan/CLOUDFLARE_ACCOUNT_ID infra-apply/CLOUDFLARE_ACCOUNT_ID production/CLOUDFLARE_ACCOUNT_ID|hex32'

CF_HOW='Manage account → Settings → Access management → Account API tokens → Create token
  → Permission policies で Start from scratch。範囲はすべて Entire Account。
  Client IP address filtering は付けない（GitHub Actions の IP は毎回変わる）。
  Review token → Create token。値は一度しか出ない。'
TF_HOW='このトークンから Terraform の状態（R2 のバケット pcb-tracer-tfstate）の鍵も計算して入れる。
  前提: R2 を有効にし、バケット pcb-tracer-tfstate（Location: Asia-Pacific）を作ってある。'
title_cf_plan='Cloudflare API トークン（plan 用・読み取り専用）'
guide_cf_plan="$CF_HOW
  名前の例: pcb-tracer-plan
  権限: D1 Read / Workers R2 Storage Read / Account Settings Read
  $TF_HOW"
fields_cf_plan='トークンの値|infra-plan/CLOUDFLARE_API_TOKEN|cftoken
R2 Access Key ID（自動計算）|infra-plan/TFSTATE_R2_ACCESS_KEY_ID|s3id
R2 Secret Access Key（自動計算）|infra-plan/TFSTATE_R2_SECRET_ACCESS_KEY|s3secret'
title_cf_apply='Cloudflare API トークン（apply 用・D1 と R2 の書き込み）'
guide_cf_apply="$CF_HOW
  名前の例: pcb-tracer-apply
  権限: D1 Edit / Workers R2 Storage Edit / Account Settings Read
  $TF_HOW"
fields_cf_apply='トークンの値|infra-apply/CLOUDFLARE_API_TOKEN|cftoken
R2 Access Key ID（自動計算）|infra-apply/TFSTATE_R2_ACCESS_KEY_ID|s3id
R2 Secret Access Key（自動計算）|infra-apply/TFSTATE_R2_SECRET_ACCESS_KEY|s3secret'
title_cf_deploy='Cloudflare API トークン（デプロイ用）'
guide_cf_deploy="$CF_HOW
  名前の例: pcb-tracer-deploy
  権限: Workers Scripts Edit / D1 Edit（migration）/ Account Settings Read
  （最初のデプロイが認証エラーになったら、右上のアイコン → Settings → API tokens の
   ユーザー側のトークンで、同じ権限で作り直す）"
fields_cf_deploy='トークンの値|production/CLOUDFLARE_API_TOKEN|cftoken'

title_oauth='GitHub OAuth App（ログイン用）'
guide_oauth='GitHub → Settings → Developer settings → OAuth Apps → 作った App
  Homepage URL: https://pcb-tracer.<サブドメイン>.workers.dev
  Authorization callback URL: 上と同じ URL + /auth/callback
  （サブドメインは Cloudflare の Workers & Pages の画面に出る）
  Client secret は Generate a new client secret で作る。一度しか出ない。'
fields_oauth='Client ID|production/OAUTH_GITHUB_CLIENT_ID|clientid
Client secret|production/OAUTH_GITHUB_CLIENT_SECRET|'

title_signing='署名鍵（写真のアップロード URL とログインの署名）'
guide_signing='自分で作る必要はない。空のまま Enter で乱数を作って入れる（表示しない）。
  入れ替えると、発行済みのアップロード URL（最長 15 分）とログイン途中の人が無効になる。'
fields_signing='署名鍵（空なら乱数）|production/SIGNING_KEY|random'

title_invite='招待用の GitHub トークン（任意）'
guide_invite='招待で GitHub のアカウント名 → ID を引くときの上限を 60 回/時（共有 IP）から 5000 回/時にする。
  無くても動く（招待がたまに 403 で失敗するようになったら入れる）。
  GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token
  Repository access: Public repositories / Permissions: 何も付けない / 有効期限: 最長'
fields_invite='トークンの値|production/INVITE_GITHUB_TOKEN|'

# ---- 共通 -------------------------------------------------------------------
mode=missing
case "${1:-}" in
  '') ;;
  --all) mode=all ;;
  --check) mode=check ;;
  --guide) mode=guide ;;
  -h|--help) sed -n '3,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "使い方: $0 [--all|--check|--guide|--help]" >&2; exit 2 ;;
esac

get() { eval "printf '%s' \"\${$1_$2}\""; } # get title account → $title_account

if [ "$mode" = guide ]; then
  for s in "${STEPS[@]}"; do
    printf '\n■ %s\n  %s\n' "$(get title "$s")" "$(get guide "$s")"
  done
  exit 0
fi

command -v gh >/dev/null || { echo "gh（GitHub CLI）が要る" >&2; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "gh auth login を先に" >&2; exit 1; }

# 入れ済みの「environment/名前」を 1 行ずつ（macOS の bash 3.2 には連想配列が無い）。
HAVE=''
load() {
  HAVE=''
  local e n
  for e in "${ENVS[@]}"; do
    gh api "repos/$REPO/environments/$e" >/dev/null 2>&1 || { echo "environment $e が $REPO に無い（docs/infra.md 手順 4）" >&2; exit 1; }
    for n in $(gh secret list --env "$e" --repo "$REPO" --json name -q '.[].name'); do HAVE="$HAVE$e/$n"$'\n'; done
  done
}
has() { case $'\n'"$HAVE" in *$'\n'"$1"$'\n'*) return 0 ;; esac; return 1; }

# 手順の状態: done（全部ある）/ part（一部だけ）/ none
state() {
  local all=1 any=0 label dests check d
  while IFS='|' read -r label dests check; do
    for d in $dests; do
      if has "$d"; then any=1; else all=0; fi
    done
  done <<< "$(get fields "$1")"
  if [ $all = 1 ]; then echo 'done'; elif [ $any = 1 ]; then echo part; else echo none; fi
}

ok_format() { # 確かめ方 値 → 0 ならよい
  case "$1" in
    hex32) [[ "$2" =~ ^[0-9a-f]{32}$ ]] ;;
    cftoken) [[ ${#2} -ge 30 && "$2" =~ ^[A-Za-z0-9_-]+$ ]] ;;
    clientid) [[ "$2" =~ ^(Iv1\.|Ov2)[0-9A-Za-z]+$ || "$2" =~ ^[0-9a-f]{20}$ ]] ;;
    *) return 0 ;;
  esac
}

# トークンの ID を Cloudflare の verify API で引く（アカウント側のトークン → だめならユーザー側）。
# トークンはヘッダーとして標準入力から curl に渡す（コマンドラインに出さない）。
ACCOUNT_ID=''
token_id() { # トークン → 標準出力に ID
  local url out id
  for url in "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/tokens/verify" "https://api.cloudflare.com/client/v4/user/tokens/verify"; do
    out=$(printf 'Authorization: Bearer %s\n' "$1" | curl -sS -H @- "$url" 2>/dev/null) || continue
    id=$(printf '%s' "$out" | python3 -c 'import json,sys
r=json.load(sys.stdin)
ok=r.get("success") and (r.get("result") or {}).get("status")=="active"
print(r["result"]["id"] if ok else "")' 2>/dev/null) || id=''
    if [ -n "$id" ]; then printf '%s' "$id"; return 0; fi
  done
  return 1
}
need_account_id() {
  [ -n "$ACCOUNT_ID" ] && return 0
  while :; do
    IFS= read -r -p "  （トークンの ID を引くのに使う）アカウント ID: " ACCOUNT_ID </dev/tty
    [[ "$ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]] && return 0
    echo "    32 桁の 16 進で。"
  done
}

# ---- --check ----------------------------------------------------------------
load
if [ "$mode" = check ]; then
  echo "$REPO の secret:"
  missing=0
  for s in "${STEPS[@]}"; do
    case "$(state "$s")" in
      done) mark='入れ済み' ;;
      part) mark='★ 一部だけ'; missing=1 ;;
      none) if [ "$s" = "$OPTIONAL" ]; then mark='（任意）'; else mark='★ まだ'; missing=1; fi ;;
    esac
    printf '  %-10s %s\n' "$mark" "$(get title "$s")"
    while IFS='|' read -r label dests check; do
      for d in $dests; do
        if has "$d"; then m='✓'; else m='·'; fi
        printf '               %s %s\n' "$m" "$d"
      done
    done <<< "$(get fields "$s")"
  done
  if [ $missing = 0 ]; then echo "必須のものはそろっている。"; else echo "★ が足りない。scripts/set-secrets.sh で入れる。"; exit 1; fi
  exit 0
fi

# ---- 入れる -----------------------------------------------------------------
echo "$REPO に secret を入れる。入力は画面に出ない。"
echo "  ? + Enter: 作り方を出す / 空のまま Enter: この手順を飛ばす / Ctrl+C: やめる"

n=0
for s in "${STEPS[@]}"; do
  n=$((n + 1))
  title=$(get title "$s")
  if [ "$mode" != all ] && [ "$(state "$s")" = "done" ]; then
    printf '\n[%d/%d] %s … 入れ済み\n' "$n" "${#STEPS[@]}" "$title"
    continue
  fi
  printf '\n[%d/%d] %s\n' "$n" "${#STEPS[@]}" "$title"
  # 1 つの操作で出る値と、それぞれの入れ先をまとめて見せる
  while IFS='|' read -r label dests check; do
    printf '  %-20s → %s\n' "$label" "${dests// /, }"
  done <<< "$(get fields "$s")"

  # その操作の値をすべて聞いてから入れる（途中で飛ばしたら、この手順は何も入れない）
  vals=()
  skipped=0
  token=''
  while IFS='|' read -r label dests check; do
    case "$check" in
      s3id)
        need_account_id
        if ! v=$(token_id "$token"); then
          echo "    トークンの ID を引けなかった（値の間違い・失効・ネットワーク）。この手順は飛ばす。"
          skipped=1; break
        fi
        vals+=("$v"); continue ;;
      s3secret)
        vals+=("$(printf '%s' "$token" | shasum -a 256 | cut -d' ' -f1)"); continue ;;
    esac
    while :; do
      IFS= read -r -s -p "  $label: " v </dev/tty
      echo
      if [ "$v" = '?' ]; then
        printf '\n  %s\n\n' "$(get guide "$s")"
        continue
      fi
      if [ -z "$v" ] && [ "$check" = random ]; then
        v=$(openssl rand -base64 32 | tr -d '\n')
        echo "    乱数を作った（表示しない）"
      fi
      if [ -z "$v" ]; then skipped=1; break; fi
      if ! ok_format "$check" "$v"; then
        echo "    形が違うように見える（? で作り方）。もう一度。"
        continue
      fi
      break
    done
    [ $skipped = 1 ] && break
    [ "$check" = cftoken ] && token=$v
    vals+=("$v")
  done <<< "$(get fields "$s")"
  if [ $skipped = 1 ]; then echo "    飛ばした（この手順は何も入れていない）"; continue; fi
  if [ "$s" = account ]; then ACCOUNT_ID=${vals[0]}; fi

  i=0
  while IFS='|' read -r label dests check; do
    for d in $dests; do
      printf '%s' "${vals[$i]}" | gh secret set "${d#*/}" --env "${d%%/*}" --repo "$REPO" >/dev/null
      echo "    → $d に入れた"
    done
    i=$((i + 1))
  done <<< "$(get fields "$s")"
done
unset v vals token

load
missing=0
for s in "${STEPS[@]}"; do
  [ "$s" = "$OPTIONAL" ] && continue
  if [ "$(state "$s")" != "done" ]; then missing=1; echo "★ まだ: $(get title "$s")"; fi
done
if [ $missing = 0 ]; then echo; echo "必須のものはそろった。"; else echo "もう一度実行すると、足りないものだけ聞く。"; exit 1; fi
