export const MAX_LOG_BYTES: number;
export const MAX_RETAINED_BYTES: number;
export const RETENTION_DAYS: number;
export function appendBoundedLog(file: string, text: string): void;
export function maintainLogDirectory(directory: string): void;
export interface LogPruneResult {
  retainedBytes: number;
  removedFiles: number;
  skippedFiles: number;
  overBudget: boolean;
}
export function pruneLogDirectory(directory: string, now?: number): LogPruneResult;
export function startLogMaintenance(directories: string[], onError?: (error: unknown) => void): () => void;
