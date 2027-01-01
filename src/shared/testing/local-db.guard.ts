import { needsProductionConfirmation } from '@/importers/gutenberg/gutenberg-cli.args';

export const canRunDestructiveDbTests = (databaseUrl?: string): boolean =>
  !!databaseUrl && !needsProductionConfirmation(databaseUrl);

export const gutenbergImportScratchDbUrl = (
  env: NodeJS.ProcessEnv,
): string | undefined =>
  canRunDestructiveDbTests(env.GUTENBERG_IMPORT_SCRATCH_DATABASE_URL)
    ? env.GUTENBERG_IMPORT_SCRATCH_DATABASE_URL
    : undefined;
