export const batchProgress = (processed: number, total: number): number =>
  total > 0 ? Math.min(99, Math.round((processed / total) * 100)) : 0;
