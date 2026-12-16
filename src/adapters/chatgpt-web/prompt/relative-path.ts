import { isAbsolute, sep } from "node:path";

/** Only for normalized output of path.relative. Each caller owns path identity. */
export function isWithinRoot(relativePath: string): boolean {
  return !isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(".." + sep);
}
