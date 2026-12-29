import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const root = path.resolve(__dirname, '../..');

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  transpilePackages: [
    '@kajola/agent-os',
    '@kajola/contracts',
    '@kajola/runtime-os',
    '@kajola/workflow-os',
  ],
  webpack(config) {
    config.resolve.alias = {
      ...config.resolve.alias,
      '@kajola/agent-os':    path.resolve(root, 'packages/agent-os/src'),
      '@kajola/contracts':   path.resolve(root, 'packages/contracts/src'),
      '@kajola/runtime-os':  path.resolve(root, 'packages/runtime-os/src'),
      '@kajola/workflow-os': path.resolve(root, 'packages/workflow-os/src'),
    };
    return config;
  },
};

export default nextConfig;
