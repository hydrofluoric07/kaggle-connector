export type BuildVariant = 'market' | 'personal';

export const legalFiles: string[];
export function requireReleaseFiles(files: string[]): void;
export function parseVariant(argv?: string[], defaultVariant?: BuildVariant): BuildVariant;
export function transformKeepAliveMarkdown(content: string, variant: BuildVariant): string;
export function auditMarketStage(stageDir: string): void;
export function auditText(file: string, text: string, market?: boolean): void;
