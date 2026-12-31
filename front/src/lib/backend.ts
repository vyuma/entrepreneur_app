import { getCloudflareContext } from "@opennextjs/cloudflare";

type Fetcher = { fetch: typeof fetch };

/**
 * バックエンド (entrepreneur-api) を呼ぶ。
 * 本番は Worker 同士のサービスバインディングで直接つなぐ（インターネットには出ない）。
 * NEXT_PUBLIC_API_URL があるときは、ローカル開発用にその URL を呼ぶ。
 */
export async function backendFetch(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) throw new Error("INTERNAL_API_SECRET が未設定です");
  const options: RequestInit = {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Internal-Token": secret,
      ...init.headers,
    },
  };

  const devUrl = process.env.NEXT_PUBLIC_API_URL;
  if (devUrl) return fetch(`${devUrl}${path}`, options);

  const { env } = await getCloudflareContext({ async: true });
  const api = (env as { API?: Fetcher }).API;
  if (!api) throw new Error("API バインディングが未設定です");
  // ホスト名は使われない（バインディング先の Worker に直接届く）
  return api.fetch(`https://entrepreneur-api${path}`, options);
}
