import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyCellExecutionResult,
  applyNotebookCellEdits,
  buildNotebookOutputsFromExecution,
  extractImagesFromRichOutputs,
  parseNotebookJson,
  serializeNotebookJson,
  stripAnsiCodes,
  summarizeNotebookCells
} from '../src/core/aiNotebook';
import { AiToolError } from '../src/core/aiPolicy';

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeSampleNotebookJson(): string {
  return JSON.stringify(
    {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: { name: 'python3', language: 'python', display_name: 'Python 3' },
        language_info: { name: 'python' }
      },
      cells: [
        {
          id: 'md01',
          cell_type: 'markdown',
          metadata: {},
          source: ['# Title\n', 'Some notes']
        },
        {
          id: 'code01',
          cell_type: 'code',
          metadata: {},
          execution_count: 1,
          source: ['import matplotlib.pyplot as plt\n', 'print("hello")'],
          outputs: [
            { output_type: 'stream', name: 'stdout', text: ['hello\n'] },
            {
              output_type: 'display_data',
              data: {
                'text/plain': ['<Figure size 640x480 with 1 Axes>'],
                'image/png': `${SAMPLE_PNG_BASE64.slice(0, 20)}\n${SAMPLE_PNG_BASE64.slice(20)}`
              },
              metadata: {}
            }
          ]
        },
        {
          id: 'code02',
          cell_type: 'code',
          metadata: {},
          execution_count: 2,
          source: '1 / 0',
          outputs: [
            {
              output_type: 'error',
              ename: 'ZeroDivisionError',
              evalue: 'division by zero',
              traceback: ['\u001b[0;31mZeroDivisionError\u001b[0m: division by zero']
            }
          ]
        }
      ]
    },
    null,
    2
  );
}

test('summarizeNotebookCells returns concise metadata, strips ANSI, and extracts images when requested', () => {
  const doc = parseNotebookJson(makeSampleNotebookJson());

  const withoutImages = summarizeNotebookCells(doc, { includeImages: false });
  assert.equal(withoutImages.totalCells, 3);
  assert.equal(withoutImages.returnedCells, 3);
  assert.equal(withoutImages.kernelName, 'python3');
  assert.equal(withoutImages.language, 'python');
  assert.equal(withoutImages.images.length, 0);
  assert.equal(withoutImages.cells[1].imageCount, 1);
  assert.equal(withoutImages.cells[2].hasError, true);
  assert.deepEqual(withoutImages.cells[2].outputs?.[0].traceback, [
    'ZeroDivisionError: division by zero'
  ]);

  const withImages = summarizeNotebookCells(doc, {
    startIndex: 1,
    endIndex: 1,
    includeImages: true
  });
  assert.equal(withImages.returnedCells, 1);
  assert.equal(withImages.images.length, 1);
  assert.equal(withImages.images[0].mimeType, 'image/png');
  assert.equal(withImages.images[0].data, SAMPLE_PNG_BASE64);
  assert.equal(withImages.images[0].cellIndex, 1);
});

test('applyNotebookCellEdits supports insert, replace, move, clearOutputs and delete cleanly', () => {
  const doc = parseNotebookJson(makeSampleNotebookJson());

  const edited = applyNotebookCellEdits(doc, [
    { action: 'insert', index: 1, cellType: 'code', source: 'x = 42\nprint(x)', cellId: 'new01' },
    { action: 'replace', cellId: 'code01', source: 'print("updated")', clearOutputs: true },
    { action: 'move', fromIndex: 0, toIndex: 3 },
    { action: 'clearOutputs', cellId: 'code02' },
    { action: 'delete', index: 3 }
  ]);

  assert.equal(edited.appliedOperations, 5);
  assert.equal(edited.totalCells, 3);
  assert.equal(edited.document.cells[0].id, 'new01');
  assert.deepEqual(edited.document.cells[0].source, ['x = 42\n', 'print(x)']);
  assert.equal(edited.document.cells[1].id, 'code01');
  assert.deepEqual(edited.document.cells[1].outputs, []);
  assert.equal(edited.document.cells[1].execution_count, null);
  assert.equal(edited.document.cells[2].id, 'code02');
  assert.deepEqual(edited.document.cells[2].outputs, []);

  // Round-trip serialization remains valid nbformat JSON.
  const reparsed = parseNotebookJson(serializeNotebookJson(edited.document));
  assert.equal(reparsed.cells.length, 3);

  assert.throws(
    () => applyNotebookCellEdits(doc, [{ action: 'delete', index: 99 }]),
    (err: unknown) => err instanceof AiToolError && err.code === 'INVALID_ARGS'
  );
  assert.throws(
    () => applyNotebookCellEdits(doc, [{ action: 'replace', cellId: 'missing', source: 'a' }]),
    (err: unknown) => err instanceof AiToolError && err.code === 'NOT_FOUND'
  );
});

test('buildNotebookOutputsFromExecution & applyCellExecutionResult persist rich outputs and extract images', () => {
  const doc = parseNotebookJson(makeSampleNotebookJson());
  const exec = {
    stdout: 'epoch 1\n',
    stderr: '',
    executionCount: 7,
    outputs: [
      { outputType: 'stream' as const, name: 'stdout' as const, text: 'epoch ' },
      { outputType: 'stream' as const, name: 'stdout' as const, text: '1\n' },
      {
        outputType: 'display_data' as const,
        data: { 'image/png': SAMPLE_PNG_BASE64, 'text/plain': '<Plot>' },
        metadata: {}
      },
      {
        outputType: 'execute_result' as const,
        executionCount: 7,
        data: { 'text/plain': '0.985' },
        metadata: {}
      }
    ]
  };

  const outputs = buildNotebookOutputsFromExecution(exec);
  // Consecutive stdout stream messages coalesce into one stream output.
  assert.equal(outputs.length, 3);
  assert.equal(outputs[0].output_type, 'stream');
  assert.deepEqual(outputs[0].text, ['epoch 1\n']);
  assert.equal(outputs[1].output_type, 'display_data');
  assert.equal(outputs[2].output_type, 'execute_result');

  const updatedDoc = applyCellExecutionResult(doc, 1, exec);
  assert.equal(updatedDoc.cells[1].execution_count, 7);
  assert.equal(updatedDoc.cells[1].outputs?.length, 3);

  const extracted = extractImagesFromRichOutputs(exec.outputs, { maxImages: 2, cellIndex: 1 });
  assert.equal(extracted.images.length, 1);
  assert.equal(extracted.images[0].data, SAMPLE_PNG_BASE64);
  assert.equal(extracted.omittedImages.length, 0);

  // Exceeding maxImages records omittedImages cleanly instead of throwing.
  const many = extractImagesFromRichOutputs(
    [exec.outputs[2], exec.outputs[2], exec.outputs[2]],
    { maxImages: 1 }
  );
  assert.equal(many.images.length, 1);
  assert.equal(many.omittedImages.length, 2);
  assert.equal(many.omittedImages[0].reason, 'maxImages');
});

test('stripAnsiCodes removes terminal escape codes', () => {
  assert.equal(stripAnsiCodes('\u001b[1;31mValueError\u001b[0m: bad input'), 'ValueError: bad input');
});
