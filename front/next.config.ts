import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactCompiler: true,
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "cdn.discordapp.com",
      },
    ],
  },
};

export default nextConfig;

// next dev でも getCloudflareContext() を使えるようにする
import("@opennextjs/cloudflare").then((m) => m.initOpenNextCloudflareForDev());
