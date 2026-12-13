import {
  parseReplayCliEnvEntries,
  validateRecordedInputVariableName,
} from '@agent-device/ad-script';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import { AppError } from '@agent-device/kernel/errors';

import { isRecord } from '@agent-device/kernel/record';

const MAX_BYTES = 64 * 1024;

export async function readReplayEnvFromStdin(cliEntries: readonly string[]): Promise<string[]> {
  let cliVars: Record<string, string>;
  try {
    cliVars = parseReplayCliEnvEntries(cliEntries, 'ad');
  } catch {
    throw new AppError('INVALID_ARGS', 'replay --env-stdin requires valid --env (-e) assignments.');
  }

  const buffer = Buffer.alloc(MAX_BYTES);
  let length = 0;
  let isTTY = false;
  try {
    const stdin = process.stdin;
    isTTY = Boolean(stdin.isTTY);
    const chunks = isTTY ? [] : stdin;
    for await (const chunk of chunks) {
      if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected bytes from stdin.');
      const offset = length;
      length += chunk.length;
      if (length > MAX_BYTES) break;
      buffer.set(chunk, offset);
    }
  } catch {
    throw new AppError('INVALID_ARGS', 'Could not read stdin for replay --env-stdin.');
  }
  if (isTTY) {
    throw new AppError('INVALID_ARGS', 'replay --env-stdin requires a pipe, not a terminal.');
  }
  if (length > MAX_BYTES) {
    throw new AppError('INVALID_ARGS', `replay --env-stdin accepts at most ${MAX_BYTES} bytes.`);
  }

  let parsed: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      buffer.subarray(0, length),
    );
    parsed = JSON.parse(text);
  } catch {
    throw new AppError('INVALID_ARGS', 'replay --env-stdin requires valid UTF-8 JSON.');
  }
  if (!isRecord(parsed)) {
    throw new AppError('INVALID_ARGS', 'replay --env-stdin requires a JSON object.');
  }

  try {
    Object.keys(parsed).forEach(validateRecordedInputVariableName);
  } catch {
    throw new AppError(
      'INVALID_ARGS',
      'replay --env-stdin requires native variable names outside the reserved AD_* namespace.',
    );
  }
  const variables = Object.entries(parsed).map(([key, value]) => {
    if (
      typeof value !== 'string' ||
      value === '' ||
      value.includes('\0') ||
      /[\uD800-\uDFFF]/u.test(value)
    ) {
      throw new AppError(
        'INVALID_ARGS',
        'replay --env-stdin values must be nonempty strings without NUL or lone surrogates.',
      );
    }
    if (Object.hasOwn(cliVars, key)) {
      throw new AppError('INVALID_ARGS', 'replay --env-stdin conflicts with --env (-e).');
    }
    return { key, value };
  });
  return [
    ...cliEntries,
    ...variables.map(({ key, value }) => {
      registerDiagnosticSensitiveValue(value);
      return `${key}=${value}`;
    }),
  ];
}
