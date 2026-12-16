import type { TextEdit } from './types';

const BOM = '\uFEFF';

/**
 * Removes a leading UTF-8 byte-order mark. JSON.parse rejects it, and editors keep it out of the document text, so positions are
 * computed on the stripped text.
 */
export function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

/** Whole-document replacement, for edits that re-serialise the document. */
export function replaceAll(text: string, newText: string): TextEdit {
  const lines = text.split('\n');
  return { startLine: 0, startChar: 0, endLine: lines.length - 1, endChar: lines[lines.length - 1].length, newText };
}
