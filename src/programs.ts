// Running a locally installed program (an image scanner, a language toolchain). Never through a shell.
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** The file of a program on PATH. Relative PATH entries are skipped, so a program in the workspace is never picked up. */
export function programOnPath(name: string): string | undefined {
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const full = path.join(dir, file);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // not in this folder
    }
  }
  return undefined;
}

export interface RunOptions {
  cwd: string;
  /** Added to the environment of this process. */
  env?: Record<string, string>;
  /** Milliseconds; 60 s when unset. */
  timeout?: number;
}

export type RunResult = { stdout: string; problem?: undefined } | { stdout?: undefined; problem: string };
export type ProgramRunner = (name: string, args: string[], options: RunOptions) => Promise<RunResult>;

const run: ProgramRunner = (name, args, { cwd, env, timeout = 60_000 }) => {
  const file = programOnPath(name);
  if (!file) return Promise.resolve({ problem: `${name} was not found on PATH` });
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env: { ...process.env, ...env }, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      resolve(error ? { problem: `${name} ${args.join(' ')} failed: ${error.killed ? 'timed out' : error.message.split('\n')[0]}` } : { stdout });
    });
  });
};

let runner = run;

/** Seam for tests; undefined restores the real runner. */
export function setProgramRunner(fn: ProgramRunner | undefined): void {
  runner = fn ?? run;
}

export const runProgram: ProgramRunner = (name, args, options) => runner(name, args, options);
