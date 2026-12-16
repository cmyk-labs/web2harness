// Adapted for Web2Harness from miuuyy/codex-chatgpt-web (MIT, see LICENSES).
// https://github.com/miuuyy/codex-chatgpt-web/commit/b693acafec4523b1c6006ea9a81bdf312f1d7521
export type UploadIdentity = { name: string; mimeType?: string };

/** Only the web service's display and processing names change. The original file bytes,
 * MIME and retry identity remain local. Never assign a converted name to two originals. */
export function attachmentNamePattern({ name, mimeType }: UploadIdentity): RegExp {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = name.slice(stem.length);
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const webp = (mimeType === "image/png" && /^\.png$/i.test(ext))
    || (mimeType === "image/jpeg" && /^\.jpe?g$/i.test(ext));
  return new RegExp(`^${escape(stem)}(?:\\s*\\(\\d[\\d-]*\\))?(?:${escape(ext)}${webp ? "|\\.webp" : ""})$`);
}

export function uploadNames(inputs: readonly (UploadIdentity | string)[]) {
  const names = inputs.map(input => typeof input === "string" ? { name: input } : input);
  const entries = names.map(file => ({ name: file.name, pattern: attachmentNamePattern(file) }));
  return (candidate: unknown): string | undefined => {
    if (typeof candidate !== "string") return;
    const matches = entries.filter(entry => entry.pattern.test(candidate));
    if (matches.length === 1) return matches[0]!.name;
  };
}
