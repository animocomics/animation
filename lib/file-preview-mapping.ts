export function fileIndexForEvidence(
  files: Array<{ type: string }>,
  requestedPage: number,
  requestedFileIndex?: number,
): number {
  if (!files.length) return 0;
  if (Number.isInteger(requestedFileIndex) && (requestedFileIndex as number) > 0) {
    return Math.min(files.length - 1, (requestedFileIndex as number) - 1);
  }

  // PDF evidence pages are scoped within one PDF, not positions in the upload list.
  const pdfIndex = files.findIndex((file) => file.type === "application/pdf");
  if (pdfIndex >= 0) return pdfIndex;

  // Legacy image-only submissions had no sourceFile field; their upload order is the best available map.
  return Math.min(files.length - 1, Math.max(0, Math.floor(requestedPage || 1) - 1));
}
