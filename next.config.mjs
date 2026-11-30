/** @type {import('next').NextConfig} */
const nextConfig = {
  allowedDevOrigins: ["*.e2b.app"],
  serverExternalPackages: ["pdfjs-dist", "@napi-rs/canvas"],
  // A single self-contained directory for the Windows build: the server, the static assets and
  // only the packages that are actually used. That directory is what the .exe carries.
  output: "standalone",
  poweredByHeader: false,
  experimental: {
    // Shared hosts can reject Next.js' default multi-process page-data build.
    cpus: 1,
    workerThreads: false,
    // Avoid a separate compiler process on shared hosts with legacy libc.
    webpackBuildWorker: false,
  },
};

export default nextConfig;
