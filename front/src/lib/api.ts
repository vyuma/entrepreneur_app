import { backendFetch } from "@/lib/backend";

export async function apiFetch(path: string, init?: RequestInit) {
  const res = await backendFetch(path, { cache: "no-store", ...init });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`API ${res.status}: ${text}`);
  }

  // 204 No Content や空ボディ（DELETE 系）は JSON にできないので null を返す
  if (res.status === 204) return null;
  const body = await res.text();
  if (!body) return null;
  return JSON.parse(body);
}
