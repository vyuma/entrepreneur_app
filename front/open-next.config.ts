import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// ページはすべてリクエスト時描画なので ISR 用のキャッシュは使わない
export default defineCloudflareConfig({});
