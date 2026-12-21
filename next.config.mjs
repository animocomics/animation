/** @type {import('next').NextConfig} */
const nextConfig = {
  allowedDevOrigins: ["*.e2b.app"],
  serverExternalPackages: ["pdfjs-dist", "@napi-rs/canvas", "clawpdf"],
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
    /*
     * Low-memory build mode, set by scripts/plesk-node22.cjs when the host is small (under ~2 GB).
     * On such a host the build does not fail with a fixed error — it is killed by the kernel while
     * compiling, which surfaces as "exit code 1" and nothing else. Two settings make it fit:
     * generate static pages one at a time, and keep the build in one process. Both cost time and
     * change nothing about the output, so they are only enabled when the memory is not there.
     */
    ...(process.env.NOMREH_BUILD_LOW_MEMORY === "1"
      ? { staticGenerationMaxConcurrency: 1, staticGenerationMinPagesPerWorker: 100000 }
      : {}),
  },
};

export default nextConfig;
