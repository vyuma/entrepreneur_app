/**
 * Discord のアイコン画像の URL に大きさを付ける。
 * Discord の CDN が縮小版を返すので、next/image の変換（サーバー経由）は使わない。
 */
export function avatarSrc(url: string, size: 128 | 256 = 128): string {
  if (!url.startsWith("https://cdn.discordapp.com/")) return url;
  const sized = new URL(url);
  sized.searchParams.set("size", String(size));
  return sized.toString();
}
