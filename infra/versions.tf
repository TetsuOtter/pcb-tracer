# Cloudflare の資源（D1・R2）。plan / apply は GitHub Actions（infra-plan / infra-apply environment）からだけ行う
# （.github/workflows/infra.yml・deploy.yml。手元では init -backend=false・validate・fmt だけ）。
# プログラムのデプロイと D1 の表（migrations）は Wrangler が受け持つ（wrangler.jsonc）。
terraform {
  required_version = "~> 1.17"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.30"
    }
  }

  # 状態は R2 のバケット pcb-tracer-tfstate に置く（ダッシュボードで 1 回だけ手で作る。docs/infra.md）。
  # bucket と endpoints はアカウント ID を含むので、CI で -backend-config に渡す。
  # 鍵は R2 の API トークン（S3 互換）を AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY に入れる。
  backend "s3" {
    key                         = "pcb-tracer/terraform.tfstate"
    region                      = "auto"
    use_lockfile                = true
    use_path_style              = true
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
  }
}

# CLOUDFLARE_API_TOKEN を環境変数から読む。
provider "cloudflare" {}
