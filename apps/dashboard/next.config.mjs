/** @type {import('next').NextConfig} */
const nextConfig = {
  // Every page is rendered in the browser, so the site is exported as plain files
  // and served by Cloudflare (wrangler.toml).
  output: "export",
  poweredByHeader: false,
  webpack: (config) => {
    config.cache = false;
    return config;
  },
};

export default nextConfig;
