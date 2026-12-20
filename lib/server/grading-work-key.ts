import { createHash } from "node:crypto";
import type { GradeApiRequest, ProviderId } from "../types";

/**
 * A private, content-addressed key for reusing an identical completed grading job.
 *
 * Submission IDs alone are not an identity for the work: a teacher can replace an image,
 * edit the answer key, switch grading mode, or change provider configuration while keeping
 * the same submission. The key therefore includes the complete validated request, exact file
 * payloads, workspace owner, provider/model and a one-way fingerprint of the API key. Only
 * the digest is retained in the in-memory job map; neither image bytes nor credentials are
 * added to a cache record or log.
 */
export function gradingWorkKey(
  ownerId: string,
  input: GradeApiRequest,
  config: { provider: ProviderId; model: string; apiKey: string },
  idempotencyKey: string,
): string {
  const { files, ...request } = input;
  const apiKeyFingerprint = createHash("sha256").update(config.apiKey).digest("hex");
  const digest = createHash("sha256");
  digest.update(JSON.stringify({
    version: 1,
    ownerId,
    provider: config.provider,
    model: config.model,
    apiKeyFingerprint,
    idempotencyKey,
    request,
    files: files.map(({ name, type }) => ({ name, type })),
  }));

  for (const file of files) {
    // Length framing makes adjacent fields unambiguous without concatenating multi-megabyte
    // image data into another temporary string.
    digest.update("\0file\0");
    digest.update(String(file.data.length));
    digest.update("\0");
    digest.update(file.data);
  }

  return `grade:${ownerId}:${digest.digest("hex")}`;
}
