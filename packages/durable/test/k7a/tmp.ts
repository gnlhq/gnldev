// Temporary files of the K-7a tests: ONE root directory per test file (`<tmpdir>/k7a-<random>`), everything a test or
// helper creates lives under it, and the whole root is removed when the file's tests end (afterAll) — and again at process
// exit, so a failing hook or a thrown test leaves nothing either. A single `rm` of the root removes everything.
// (A child process that was SIGKILLed writes only inside these directories: the parent removes them.)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

let root: string | undefined;
const removeRoot = () => { if (root) { try { rmSync(root, { recursive: true, force: true }); } catch { /* gone */ } root = undefined; } };
process.on('exit', removeRoot);
afterAll(removeRoot);

/** The file's root directory, created on first use. */
export const tmpRoot = (): string => (root ??= mkdtempSync(join(tmpdir(), 'k7a-')));
/** A new directory under the root. */
export const tmpDir = (label: string): string => mkdtempSync(join(tmpRoot(), `${label}-`));
/** Removes a directory or file created under the root now (a crash point's copy, a place that was dropped). */
export const removeNow = (path: string): void => { try { rmSync(path, { recursive: true, force: true }); } catch { /* gone */ } };
