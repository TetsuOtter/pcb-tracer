variable "account_id" {
  description = "Cloudflare のアカウント ID（CI では TF_VAR_account_id）"
  type        = string
}

variable "location" {
  description = "D1 の主な置き場所と R2 の置き場所の希望（wnam, enam, weur, eeur, apac, oc）"
  type        = string
  default     = "apac"
}
