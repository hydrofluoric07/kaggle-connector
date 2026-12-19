import { randomBytes } from 'node:crypto';
import { AiToolError } from './aiPolicy';

export type NotebookCellType = 'code' | 'markdown' | 'raw';

export type SupportedImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface NotebookOutput {
  output_type: string;
  name?: string;
  text?: string | string[];
  data?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  execution_count?: number | null;
  ename?: string;
  evalue?: string;
  traceback?: string[];
  [key: string]: unknown;
}

export interface NotebookCell {
  id?: string;
  cell_type: NotebookCellType;
  source: string | string[];
  metadata: Record<string, unknown>;
  execution_count?: number | null;
  outputs?: NotebookOutput[];
  attachments?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface NotebookDocument {
  nbformat: number;
  nbformat_minor: number;
  metadata: Record<string, unknown>;
  cells: NotebookCell[];
  [key: string]: unknown;
}

export interface ExtractedNotebookImage {
  data: string;
  mimeType: SupportedImageMimeType;
  cellIndex?: number;
  outputIndex: number;
  bytes: number;
}

export interface OmittedNotebookImage {
  cellIndex?: number;
  outputIndex: number;
  mimeType: string;
  reason: 'maxImages' | 'singleTooLarge' | 'totalTooLarge' | 'invalidBase64';
  bytes?: number;
}

export interface NotebookOutputSummary {
  outputType: string;
  streamName?: string;
  text?: string;
  mimeTypes?: string[];
  hasImage?: boolean;
  errorName?: string;
  errorValue?: string;
  traceback?: string[];
  truncated?: boolean;
}

export interface NotebookCellSummary {
  index: number;
  id?: string;
  cellType: NotebookCellType;
  executionCount?: number | null;
  source: string;
  lineCount: number;
  outputCount: number;
  imageCount: number;
  hasError: boolean;
  outputs?: NotebookOutputSummary[];
}

export interface SummarizeNotebookOptions {
  startIndex?: number;
  endIndex?: number;
  cellTypes?: readonly NotebookCellType[];
  includeOutputs?: boolean;
  includeImages?: boolean;
  maxImages?: number;
  maxOutputChars?: number;
}

export interface SummarizeNotebookResult {
  nbformat: number;
  nbformatMinor: number;
  kernelName?: string;
  language?: string;
  totalCells: number;
  returnedCells: number;
  cells: NotebookCellSummary[];
  images: ExtractedNotebookImage[];
  omittedImages: OmittedNotebookImage[];
}

export type NotebookCellEditOp =
  | {
      action: 'replace';
      index?: number;
      cellId?: string;
      source: string;
      cellType?: NotebookCellType;
      clearOutputs?: boolean;
    }
  | {
      action: 'insert';
      index?: number;
      cellType?: NotebookCellType;
      source: string;
      cellId?: string;
    }
  | {
      action: 'delete';
      index?: number;
      cellId?: string;
    }
  | {
      action: 'move';
      fromIndex?: number;
      cellId?: string;
      toIndex: number;
    }
  | {
      action: 'clearOutputs';
      index?: number;
      cellId?: string;
      all?: boolean;
    };

export interface ApplyNotebookEditsResult {
  document: NotebookDocument;
  appliedOperations: number;
  totalCells: number;
  affectedIndices: number[];
}

export interface KernelRichOutputLike {
  outputType: 'stream' | 'execute_result' | 'display_data' | 'error';
  name?: 'stdout' | 'stderr';
  text?: string;
  executionCount?: number | null;
  data?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  ename?: string;
  evalue?: string;
  traceback?: string[];
}

export interface KernelExecutionOutputLike {
  stdout: string;
  stderr: string;
  errorName?: string;
  errorValue?: string;
  traceback?: string[];
  executionCount?: number | null;
  outputs?: readonly KernelRichOutputLike[];
}

export const DEFAULT_MAX_NOTEBOOK_IMAGES = 3;
export const MAX_NOTEBOOK_IMAGES_LIMIT = 5;
export const MAX_SINGLE_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_CHARS = 4000;

const SUPPORTED_IMAGE_MIMES: readonly SupportedImageMimeType[] = [
  'image/png',
  'image/jpeg',
  'image/webp'
];

export function stripAnsiCodes(text: string): string {
  // Strip CSI and OSC terminal escape sequences.
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g,
    ''
  );
}

export function joinJupyterText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item : String(item ?? ''))).join('');
  }
  return value === undefined || value === null ? '' : String(value);
}

export function splitJupyterSourceLines(source: string): string[] {
  if (!source) {
    return [];
  }
  const normalized = source.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  const result: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    if (i < rawLines.length - 1) {
      result.push(`${rawLines[i]}\n`);
    } else if (rawLines[i].length > 0) {
      result.push(rawLines[i]);
    }
  }
  return result;
}

export function createCellId(): string {
  return randomBytes(4).toString('hex');
}

export function parseNotebookJson(rawText: string): NotebookDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new AiToolError('INVALID_ARGS', 'Notebook (.ipynb) is not valid JSON.', {
      cause: error
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AiToolError('INVALID_ARGS', 'Notebook root must be a JSON object.');
  }
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.cells)) {
    throw new AiToolError('INVALID_ARGS', 'Notebook is missing a cells array.');
  }
  const nbformat = typeof record.nbformat === 'number' && Number.isFinite(record.nbformat)
    ? record.nbformat
    : 4;
  const nbformatMinor =
    typeof record.nbformat_minor === 'number' && Number.isFinite(record.nbformat_minor)
      ? record.nbformat_minor
      : 5;
  const metadata =
    record.metadata && typeof record.metadata === 'object' && !Array.isArray(record.metadata)
      ? { ...(record.metadata as Record<string, unknown>) }
      : {};

  const cells: NotebookCell[] = record.cells.map((rawCell, idx) => {
    if (!rawCell || typeof rawCell !== 'object' || Array.isArray(rawCell)) {
      throw new AiToolError('INVALID_ARGS', `Notebook cell #${idx} is not a valid object.`);
    }
    const cellRecord = rawCell as Record<string, unknown>;
    const cellType = normalizeCellType(cellRecord.cell_type);
    const cellMeta =
      cellRecord.metadata &&
      typeof cellRecord.metadata === 'object' &&
      !Array.isArray(cellRecord.metadata)
        ? { ...(cellRecord.metadata as Record<string, unknown>) }
        : {};
    const normalized: NotebookCell = {
      ...cellRecord,
      cell_type: cellType,
      metadata: cellMeta,
      source:
        typeof cellRecord.source === 'string' || Array.isArray(cellRecord.source)
          ? cellRecord.source
          : ''
    };
    if (typeof cellRecord.id === 'string' && cellRecord.id.trim()) {
      normalized.id = cellRecord.id;
    }
    if (cellType === 'code') {
      normalized.execution_count =
        typeof cellRecord.execution_count === 'number' ? cellRecord.execution_count : null;
      normalized.outputs = Array.isArray(cellRecord.outputs)
        ? (cellRecord.outputs as NotebookOutput[])
        : [];
    }
    return normalized;
  });

  return {
    ...record,
    nbformat,
    nbformat_minor: nbformatMinor,
    metadata,
    cells
  };
}

export function serializeNotebookJson(doc: NotebookDocument): string {
  return `${JSON.stringify(doc, null, 1)}\n`;
}

export function summarizeNotebookCells(
  doc: NotebookDocument,
  options: SummarizeNotebookOptions = {}
): SummarizeNotebookResult {
  const totalCells = doc.cells.length;
  const startIndex =
    options.startIndex !== undefined ? Math.max(0, Math.floor(options.startIndex)) : 0;
  const endIndex =
    options.endIndex !== undefined
      ? Math.min(totalCells - 1, Math.floor(options.endIndex))
      : totalCells - 1;

  if (options.endIndex !== undefined && Math.floor(options.endIndex) < startIndex) {
    throw new AiToolError(
      'INVALID_ARGS',
      `endIndex (${Math.floor(options.endIndex)}) cannot be less than startIndex (${startIndex}).`
    );
  }

  const allowedTypes =
    options.cellTypes && options.cellTypes.length > 0 ? new Set(options.cellTypes) : undefined;
  const includeOutputs = options.includeOutputs !== false;
  const includeImages = options.includeImages === true;
  const maxImages = clampMaxImages(options.maxImages);
  const maxOutputChars = Math.max(256, options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS);

  const summaries: NotebookCellSummary[] = [];
  const images: ExtractedNotebookImage[] = [];
  const omittedImages: OmittedNotebookImage[] = [];
  let totalImageBytes = 0;

  for (let index = startIndex; index <= endIndex && index < totalCells; index += 1) {
    const cell = doc.cells[index];
    if (allowedTypes && !allowedTypes.has(cell.cell_type)) {
      continue;
    }
    const source = joinJupyterText(cell.source);
    const lineCount = source.length === 0 ? 0 : source.split(/\r?\n/).length;
    const rawOutputs = Array.isArray(cell.outputs) ? cell.outputs : [];
    let imageCount = 0;
    let hasError = false;
    const outputSummaries: NotebookOutputSummary[] = [];

    for (let outIdx = 0; outIdx < rawOutputs.length; outIdx += 1) {
      const output = rawOutputs[outIdx];
      if (!output || typeof output !== 'object') {
        continue;
      }
      if (output.output_type === 'error') {
        hasError = true;
      }
      const imgMime = findPreferredImageMime(output.data);
      if (imgMime) {
        imageCount += 1;
        if (includeImages && output.data) {
          const extracted = tryExtractImage(output.data[imgMime], imgMime, {
            cellIndex: index,
            outputIndex: outIdx,
            currentCount: images.length,
            maxImages,
            totalImageBytes
          });
          if (extracted.image) {
            images.push(extracted.image);
            totalImageBytes += extracted.image.bytes;
          } else if (extracted.omitted) {
            omittedImages.push(extracted.omitted);
          }
        }
      }
      if (includeOutputs) {
        outputSummaries.push(summarizeSingleOutput(output, maxOutputChars));
      }
    }

    const summary: NotebookCellSummary = {
      index,
      id: cell.id,
      cellType: cell.cell_type,
      executionCount: cell.cell_type === 'code' ? (cell.execution_count ?? null) : undefined,
      source,
      lineCount,
      outputCount: rawOutputs.length,
      imageCount,
      hasError
    };
    if (includeOutputs) {
      summary.outputs = outputSummaries;
    }
    summaries.push(summary);
  }

  const kernelspec = doc.metadata?.kernelspec as Record<string, unknown> | undefined;
  const languageInfo = doc.metadata?.language_info as Record<string, unknown> | undefined;

  return {
    nbformat: doc.nbformat,
    nbformatMinor: doc.nbformat_minor,
    kernelName: typeof kernelspec?.name === 'string' ? kernelspec.name : undefined,
    language:
      typeof languageInfo?.name === 'string'
        ? languageInfo.name
        : typeof kernelspec?.language === 'string'
          ? kernelspec.language
          : undefined,
    totalCells,
    returnedCells: summaries.length,
    cells: summaries,
    images,
    omittedImages
  };
}

export function applyNotebookCellEdits(
  doc: NotebookDocument,
  operations: readonly NotebookCellEditOp[]
): ApplyNotebookEditsResult {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new AiToolError('INVALID_ARGS', 'operations cannot be empty; provide at least one cell edit operation.');
  }

  const nextCells: NotebookCell[] = doc.cells.map((cell) => ({
    ...cell,
    metadata: { ...cell.metadata },
    ...(Array.isArray(cell.outputs) ? { outputs: [...cell.outputs] } : {})
  }));
  const affectedIndices = new Set<number>();

  for (let opIdx = 0; opIdx < operations.length; opIdx += 1) {
    const op = operations[opIdx];
    switch (op.action) {
      case 'replace': {
        const idx = resolveCellIndex(nextCells, op.index, op.cellId, opIdx);
        const existing = nextCells[idx];
        const nextType = op.cellType ? normalizeCellType(op.cellType) : existing.cell_type;
        const updated: NotebookCell = {
          ...existing,
          cell_type: nextType,
          source: splitJupyterSourceLines(op.source)
        };
        if (nextType === 'code') {
          if (op.clearOutputs || existing.cell_type !== 'code') {
            updated.outputs = [];
            updated.execution_count = null;
          } else {
            updated.outputs = Array.isArray(existing.outputs) ? existing.outputs : [];
            updated.execution_count = existing.execution_count ?? null;
          }
        } else {
          delete updated.outputs;
          delete updated.execution_count;
        }
        nextCells[idx] = updated;
        affectedIndices.add(idx);
        break;
      }

      case 'insert': {
        const cellType = normalizeCellType(op.cellType ?? 'code');
        const targetIndex =
          op.index === undefined
            ? nextCells.length
            : Math.max(0, Math.min(nextCells.length, Math.floor(op.index)));
        const newCell: NotebookCell = {
          id: op.cellId?.trim() || createCellId(),
          cell_type: cellType,
          metadata: {},
          source: splitJupyterSourceLines(op.source)
        };
        if (cellType === 'code') {
          newCell.execution_count = null;
          newCell.outputs = [];
        }
        nextCells.splice(targetIndex, 0, newCell);
        affectedIndices.add(targetIndex);
        break;
      }

      case 'delete': {
        const idx = resolveCellIndex(nextCells, op.index, op.cellId, opIdx);
        nextCells.splice(idx, 1);
        affectedIndices.add(idx);
        break;
      }

      case 'move': {
        const fromIdx = resolveCellIndex(nextCells, op.fromIndex, op.cellId, opIdx);
        const [moved] = nextCells.splice(fromIdx, 1);
        const toIdx = Math.max(0, Math.min(nextCells.length, Math.floor(op.toIndex)));
        nextCells.splice(toIdx, 0, moved);
        affectedIndices.add(fromIdx);
        affectedIndices.add(toIdx);
        break;
      }

      case 'clearOutputs': {
        if (op.all) {
          for (let i = 0; i < nextCells.length; i += 1) {
            if (nextCells[i].cell_type === 'code') {
              nextCells[i] = {
                ...nextCells[i],
                outputs: [],
                execution_count: null
              };
              affectedIndices.add(i);
            }
          }
        } else {
          const idx = resolveCellIndex(nextCells, op.index, op.cellId, opIdx);
          if (nextCells[idx].cell_type === 'code') {
            nextCells[idx] = {
              ...nextCells[idx],
              outputs: [],
              execution_count: null
            };
          }
          affectedIndices.add(idx);
        }
        break;
      }
    }
  }

  return {
    document: {
      ...doc,
      cells: nextCells
    },
    appliedOperations: operations.length,
    totalCells: nextCells.length,
    affectedIndices: [...affectedIndices].sort((a, b) => a - b)
  };
}

export function buildNotebookOutputsFromExecution(
  execResult: KernelExecutionOutputLike
): NotebookOutput[] {
  if (execResult.outputs && execResult.outputs.length > 0) {
    const converted: NotebookOutput[] = [];
    for (const item of execResult.outputs) {
      if (item.outputType === 'stream') {
        const text = item.text ?? '';
        const name = item.name === 'stderr' ? 'stderr' : 'stdout';
        const prev = converted.at(-1);
        if (prev && prev.output_type === 'stream' && prev.name === name) {
          prev.text = splitJupyterSourceLines(joinJupyterText(prev.text) + text);
        } else {
          converted.push({
            output_type: 'stream',
            name,
            text: splitJupyterSourceLines(text)
          });
        }
      } else if (item.outputType === 'execute_result') {
        converted.push({
          output_type: 'execute_result',
          execution_count: item.executionCount ?? execResult.executionCount ?? null,
          data: item.data ?? {},
          metadata: item.metadata ?? {}
        });
      } else if (item.outputType === 'display_data') {
        converted.push({
          output_type: 'display_data',
          data: item.data ?? {},
          metadata: item.metadata ?? {}
        });
      } else if (item.outputType === 'error') {
        converted.push({
          output_type: 'error',
          ename: item.ename ?? execResult.errorName ?? 'Error',
          evalue: item.evalue ?? execResult.errorValue ?? '',
          traceback: Array.isArray(item.traceback) ? [...item.traceback] : []
        });
      }
    }
    return converted;
  }

  // Fallback when rich outputs array was not populated.
  const fallback: NotebookOutput[] = [];
  if (execResult.stdout) {
    fallback.push({
      output_type: 'stream',
      name: 'stdout',
      text: splitJupyterSourceLines(execResult.stdout)
    });
  }
  if (execResult.stderr) {
    fallback.push({
      output_type: 'stream',
      name: 'stderr',
      text: splitJupyterSourceLines(execResult.stderr)
    });
  }
  if (execResult.errorName) {
    fallback.push({
      output_type: 'error',
      ename: execResult.errorName,
      evalue: execResult.errorValue ?? '',
      traceback: Array.isArray(execResult.traceback) ? [...execResult.traceback] : []
    });
  }
  return fallback;
}

export function applyCellExecutionResult(
  doc: NotebookDocument,
  cellIndex: number,
  execResult: KernelExecutionOutputLike
): NotebookDocument {
  if (cellIndex < 0 || cellIndex >= doc.cells.length) {
    throw new AiToolError('INVALID_ARGS', `cellIndex (${cellIndex}) is out of range (total ${doc.cells.length} cells).`);
  }
  const target = doc.cells[cellIndex];
  const outputs = buildNotebookOutputsFromExecution(execResult);
  const nextCells = [...doc.cells];
  nextCells[cellIndex] = {
    ...target,
    execution_count:
      execResult.executionCount !== undefined
        ? execResult.executionCount
        : (target.execution_count ?? null),
    outputs
  };
  return {
    ...doc,
    cells: nextCells
  };
}

export function extractImagesFromRichOutputs(
  outputs: readonly KernelRichOutputLike[] | undefined,
  options: { maxImages?: number; cellIndex?: number; existingCount?: number; existingBytes?: number } = {}
): {
  images: ExtractedNotebookImage[];
  omittedImages: OmittedNotebookImage[];
  totalBytes: number;
} {
  const images: ExtractedNotebookImage[] = [];
  const omittedImages: OmittedNotebookImage[] = [];
  if (!outputs || outputs.length === 0) {
    return { images, omittedImages, totalBytes: options.existingBytes ?? 0 };
  }

  const maxImages = clampMaxImages(options.maxImages);
  let totalBytes = options.existingBytes ?? 0;
  const baseCount = options.existingCount ?? 0;

  for (let i = 0; i < outputs.length; i += 1) {
    const out = outputs[i];
    if (out.outputType !== 'display_data' && out.outputType !== 'execute_result') {
      continue;
    }
    const mime = findPreferredImageMime(out.data);
    if (!mime || !out.data) {
      continue;
    }
    const res = tryExtractImage(out.data[mime], mime, {
      cellIndex: options.cellIndex,
      outputIndex: i,
      currentCount: baseCount + images.length,
      maxImages,
      totalImageBytes: totalBytes
    });
    if (res.image) {
      images.push(res.image);
      totalBytes += res.image.bytes;
    } else if (res.omitted) {
      omittedImages.push(res.omitted);
    }
  }

  return { images, omittedImages, totalBytes };
}

export function clampMaxImages(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_MAX_NOTEBOOK_IMAGES;
  }
  return Math.min(MAX_NOTEBOOK_IMAGES_LIMIT, Math.max(1, Math.floor(value)));
}

function normalizeCellType(value: unknown): NotebookCellType {
  if (value === 'markdown' || value === 'raw') {
    return value;
  }
  return 'code';
}

function resolveCellIndex(
  cells: readonly NotebookCell[],
  index: number | undefined,
  cellId: string | undefined,
  opIdx: number
): number {
  if (typeof cellId === 'string' && cellId.trim()) {
    const found = cells.findIndex((c) => c.id === cellId.trim());
    if (found < 0) {
      throw new AiToolError('NOT_FOUND', `Operation #${opIdx + 1} did not find cellId="${cellId}".`);
    }
    return found;
  }
  if (typeof index !== 'number' || !Number.isFinite(index)) {
    throw new AiToolError('INVALID_ARGS', `Operation #${opIdx + 1} must provide index or cellId.`);
  }
  const normalized = Math.floor(index);
  if (normalized < 0 || normalized >= cells.length) {
    throw new AiToolError(
      'INVALID_ARGS',
      `Operation #${opIdx + 1} index (${normalized}) is out of range (total ${cells.length} cells).`
    );
  }
  return normalized;
}

function findPreferredImageMime(
  data: Record<string, unknown> | undefined
): SupportedImageMimeType | undefined {
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  for (const mime of SUPPORTED_IMAGE_MIMES) {
    if (data[mime] !== undefined && data[mime] !== null) {
      return mime;
    }
  }
  return undefined;
}

function tryExtractImage(
  rawValue: unknown,
  mimeType: SupportedImageMimeType,
  ctx: {
    cellIndex?: number;
    outputIndex: number;
    currentCount: number;
    maxImages: number;
    totalImageBytes: number;
  }
): { image?: ExtractedNotebookImage; omitted?: OmittedNotebookImage } {
  if (ctx.currentCount >= ctx.maxImages) {
    return {
      omitted: {
        cellIndex: ctx.cellIndex,
        outputIndex: ctx.outputIndex,
        mimeType,
        reason: 'maxImages'
      }
    };
  }
  const cleaned = joinJupyterText(rawValue).replace(/\s+/g, '');
  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    return {
      omitted: {
        cellIndex: ctx.cellIndex,
        outputIndex: ctx.outputIndex,
        mimeType,
        reason: 'invalidBase64'
      }
    };
  }
  const approxBytes = Math.floor((cleaned.length * 3) / 4);
  if (approxBytes > MAX_SINGLE_IMAGE_BYTES) {
    return {
      omitted: {
        cellIndex: ctx.cellIndex,
        outputIndex: ctx.outputIndex,
        mimeType,
        reason: 'singleTooLarge',
        bytes: approxBytes
      }
    };
  }
  if (ctx.totalImageBytes + approxBytes > MAX_TOTAL_IMAGE_BYTES) {
    return {
      omitted: {
        cellIndex: ctx.cellIndex,
        outputIndex: ctx.outputIndex,
        mimeType,
        reason: 'totalTooLarge',
        bytes: approxBytes
      }
    };
  }
  return {
    image: {
      data: cleaned,
      mimeType,
      cellIndex: ctx.cellIndex,
      outputIndex: ctx.outputIndex,
      bytes: approxBytes
    }
  };
}

function summarizeSingleOutput(
  output: NotebookOutput,
  maxChars: number
): NotebookOutputSummary {
  const outputType = String(output.output_type ?? 'unknown');
  if (outputType === 'stream') {
    const raw = stripAnsiCodes(joinJupyterText(output.text));
    const truncated = raw.length > maxChars;
    return {
      outputType,
      streamName: typeof output.name === 'string' ? output.name : 'stdout',
      text: truncated ? `${raw.slice(0, maxChars)}\n...[truncated ${raw.length - maxChars} chars]` : raw,
      truncated
    };
  }

  if (outputType === 'error') {
    const traceback = Array.isArray(output.traceback)
      ? output.traceback.map((line) => stripAnsiCodes(String(line)))
      : [];
    return {
      outputType,
      errorName: typeof output.ename === 'string' ? output.ename : 'Error',
      errorValue: stripAnsiCodes(typeof output.evalue === 'string' ? output.evalue : ''),
      traceback
    };
  }

  const data = output.data && typeof output.data === 'object' ? output.data : {};
  const mimeTypes = Object.keys(data);
  const hasImage = Boolean(findPreferredImageMime(data));
  let text: string | undefined;
  let truncated = false;
  if (data['text/plain'] !== undefined) {
    const plain = stripAnsiCodes(joinJupyterText(data['text/plain']));
    truncated = plain.length > maxChars;
    text = truncated
      ? `${plain.slice(0, maxChars)}\n...[truncated ${plain.length - maxChars} chars]`
      : plain;
  } else if (data['application/json'] !== undefined) {
    const raw = JSON.stringify(data['application/json']);
    truncated = raw.length > maxChars;
    text = truncated ? `${raw.slice(0, maxChars)}...` : raw;
  }

  return {
    outputType,
    mimeTypes,
    hasImage,
    text,
    truncated
  };
}
