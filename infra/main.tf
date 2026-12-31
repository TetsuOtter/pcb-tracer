# 写真以外のデータ（プロジェクト・基板・配線など。D1）。名前は wrangler.jsonc の d1_databases と一致させる
# （ID はデプロイのときに deploy.yml が名前から引いて wrangler.jsonc に入れる）。
resource "cloudflare_d1_database" "main" {
  account_id            = var.account_id
  name                  = "pcb-tracer"
  primary_location_hint = var.location
  # 書かないと provider（5.30）が毎回 in-place の更新を出す（file_size などが known after apply になる）。
  # 作ったときの値（読み取りの複製なし）をそのまま書いておく。
  read_replication = {
    mode = "disabled"
  }

  lifecycle {
    # 作り直すと中身が消えるので、Terraform からは消させない。
    prevent_destroy = true
    # 置き場所の希望は作るときにしか効かない。後から変わって見えても作り直さない。
    ignore_changes = [primary_location_hint]
  }
}

# 写真。名前は wrangler.jsonc の r2_buckets と一致させる。
resource "cloudflare_r2_bucket" "photos" {
  account_id = var.account_id
  name       = "pcb-tracer-photos"
  location   = var.location

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [location]
  }
}

output "d1_database_id" {
  description = "wrangler.jsonc の d1_databases[0].database_id に書く値"
  value       = cloudflare_d1_database.main.id
}
