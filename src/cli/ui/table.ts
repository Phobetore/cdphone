import { widthOf } from './text.js';

/** Gives one line per row. The cells can have colours. */
export function alignColumns(rows: string[][], gap = 3): string[] {
  const count = Math.max(0, ...rows.map((row) => row.length));
  const widths = Array.from({ length: count }, (_, column) => (
    Math.max(...rows.map((row) => widthOf(row[column] ?? '')))
  ));
  return rows.map((row) => (
    row.map((cell, column) => cell + ' '.repeat(widths[column]! + gap - widthOf(cell))).join('').trimEnd()
  ));
}
