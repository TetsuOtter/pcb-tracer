/** Table の RowKey にも使えるよう、英数字だけの id を作る。 */
export function newId(prefix: string): string {
  const a = new Uint8Array(9);
  crypto.getRandomValues(a);
  let s = '';
  for (const v of a) s += (v % 36).toString(36);
  return prefix + Date.now().toString(36) + s;
}
