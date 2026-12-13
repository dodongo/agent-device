import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { emitDiagnostic, flushDiagnosticsToSessionFile } from '@agent-device/host-kit/diagnostics';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { afterEach, expect, test, vi } from 'vitest';
import { runCliCapture } from './cli-capture.ts';

const secret = 'synthetic-secret-🧪=value\n';

afterEach(() => {
  vi.restoreAllMocks();
});

function pipeStdin(chunks: Iterable<Buffer> | AsyncIterable<Buffer>, isTTY = false) {
  return vi
    .spyOn(process, 'stdin', 'get')
    .mockReturnValue(Object.assign(Readable.from(chunks), { isTTY }) as typeof process.stdin);
}

function createReplay() {
  const cwd = mkdtempForTestSync('agent-device-replay-env-stdin-');
  fs.writeFileSync(path.join(cwd, 'flow.ad'), 'fill id="field" "${TOKEN}"\n');
  return cwd;
}

test('replay --env-stdin sends values only through replayEnv and redacts diagnostics', async () => {
  const cwd = createReplay();
  const json = Buffer.from(JSON.stringify({ TOKEN: secret, _KEY2: '  spaced  ' }) + '\n');
  const stdin = pipeStdin(Array.from(json, (byte) => Buffer.of(byte)));
  let diagnostic = '';
  const result = await runCliCapture(
    ['replay', 'flow.ad', '--env-stdin', '-e', 'PLAIN=value', '--json'],
    {
      cwd,
      sendToDaemon: async (request) => {
        emitDiagnostic({ phase: 'stdin-test', data: { received: secret } });
        const output = flushDiagnosticsToSessionFile({ force: true });
        if (output) diagnostic = fs.readFileSync(output.path, 'utf8');
        expect(request.flags?.replayEnv).toEqual([
          'PLAIN=value',
          `TOKEN=${secret}`,
          '_KEY2=  spaced  ',
        ]);
        return { ok: true, data: { replayed: 1 } };
      },
    },
  );
  expect(result.code).toBeNull();
  expect(result.calls).toHaveLength(1);
  expect(stdin).toHaveBeenCalledTimes(1);
  expect(result.calls[0]?.positionals).toEqual(['flow.ad']);
  expect(result.calls[0]?.flags).not.toHaveProperty('replayEnvStdin');
  expect(result.calls[0]?.flags?.replayShellEnv).not.toHaveProperty('AD_VAR_TOKEN');
  expect(result.calls[0]?.flags?.replayScriptSource?.files).toEqual({
    [path.join(fs.realpathSync(cwd), 'flow.ad')]: 'fill id="field" "${TOKEN}"\n',
  });
  expect(result.stdout).toContain('"success": true');
  expect(diagnostic).toContain('stdin-test');
  expect(result.stdout + result.stderr + diagnostic).not.toContain('synthetic-secret');
});

test('ordinary replay keeps -e behavior without reading stdin', async () => {
  const stdin = pipeStdin([]);
  const result = await runCliCapture(['replay', 'flow.ad', '-e', 'TOKEN=argv', '--json'], {
    cwd: createReplay(),
    defaultResponse: { ok: true, data: { replayed: 1 } },
  });
  expect(result.code).toBeNull();
  expect(stdin).not.toHaveBeenCalled();
  expect(result.calls[0]?.flags?.replayEnv).toEqual(['TOKEN=argv']);
});

test('replay --env-stdin --help does not read stdin', async () => {
  const stdin = pipeStdin([]);
  const result = await runCliCapture(['replay', '--env-stdin', '--help'], {
    cwd: createReplay(),
  });
  expect(result.code).toBe(0);
  expect(stdin).not.toHaveBeenCalled();
  expect(result.calls).toHaveLength(0);
});

test.each([
  ['export', ['replay', 'export', 'flow.ad', '--env-stdin'], 'does not support --env-stdin'],
  ['Maestro flag', ['replay', 'flow.ad', '--maestro', '--env-stdin'], 'only for native replay'],
  ['YAML', ['replay', 'flow.YML', '--env-stdin'], 'only for native replay'],
  ['normalized YAML', ['replay', 'flow.yaml/.', '--env-stdin'], 'only for native replay'],
  ['test', ['test', 'flow.ad', '--env-stdin'], 'not supported for command test'],
  [
    'batch flag',
    ['batch', '--env-stdin', '--steps', '[{"command":"back"}]'],
    'not supported for command batch',
  ],
  [
    'batch input',
    ['batch', '--steps', '[{"command":"back","input":{"replayEnvStdin":true}}]'],
    'replayEnvStdin',
  ],
  ['missing path', ['replay', '--env-stdin'], 'replay requires path'],
  ['extra path', ['replay', 'flow.ad', 'extra.ad', '--env-stdin'], 'exactly one input path'],
  [
    'unsupported --out',
    ['replay', 'flow.ad', '--env-stdin', '--out', 'output'],
    'only supported with replay export',
  ],
] as const)('replay stdin is not read for %s', async (_name, argv, message) => {
  const stdin = pipeStdin([]);
  const result = await runCliCapture([...argv, '--json'], { cwd: createReplay() });
  expect(stdin).not.toHaveBeenCalled();
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('INVALID_ARGS');
  expect(result.stdout).toContain(message);
  expect(result.calls).toHaveLength(0);
});

test('project config cannot set replayEnvStdin', async () => {
  const stdin = pipeStdin([]);
  const cwd = createReplay();
  fs.writeFileSync(path.join(cwd, 'agent-device.json'), '{"replayEnvStdin":true}');
  const result = await runCliCapture(['replay', 'flow.ad', '--json'], { cwd });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('not allowed in project config file');
  expect(stdin).not.toHaveBeenCalled();
  expect(result.calls).toHaveLength(0);
});

test.each([
  ['terminal', '{}', 'terminal'],
  ['empty stream', '', 'valid UTF-8 JSON'],
  ['invalid JSON', '{"TOKEN":"synthetic-secret",broken', 'valid UTF-8 JSON'],
  [
    'invalid UTF-8',
    Buffer.concat([Buffer.from('synthetic-secret'), Buffer.of(0xff)]),
    'valid UTF-8 JSON',
  ],
  ['overflow', 'synthetic-secret'.padEnd(64 * 1024 + 1), '65536'],
  ['array', '["synthetic-secret"]', 'JSON object'],
  ['null', 'null', 'JSON object'],
  ['scalar', '"synthetic-secret"', 'JSON object'],
  ['non-string value', '{"TOKEN":["synthetic-secret"]}', 'nonempty strings'],
  ['empty value', '{"TOKEN":""}', 'nonempty strings'],
  ['NUL', String.raw`{"TOKEN":"synthetic-secret\u0000"}`, 'nonempty strings'],
  ['lone surrogate', String.raw`{"TOKEN":"synthetic-secret\ud800"}`, 'nonempty strings'],
  ['invalid key', '{"synthetic-secret":"synthetic-secret"}', 'variable names'],
  ['assignment in key', '{"TOKEN=synthetic-secret":"synthetic-secret"}', 'variable names'],
  ['prototype key', '{"__proto__":"synthetic-secret"}', 'variable names'],
  ['reserved key', '{"AD_PRIVATE":"synthetic-secret"}', 'variable names'],
  ['NUL in key', String.raw`{"TOKEN\u0000":"synthetic-secret"}`, 'variable names'],
] as const)('replay --env-stdin rejects %s without echoing input', async (name, value, message) => {
  const stdin = pipeStdin([Buffer.from(value)], name === 'terminal');
  const result = await runCliCapture(['replay', 'flow.ad', '--env-stdin', '--json'], {
    cwd: createReplay(),
  });
  expect(stdin).toHaveBeenCalledTimes(1);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('INVALID_ARGS');
  expect(result.stdout).toContain(message);
  expect(result.stdout + result.stderr).not.toContain('synthetic-secret');
  expect(result.calls).toHaveLength(0);
});

test('replay --env-stdin accepts exactly 64 KiB including trailing whitespace', async () => {
  pipeStdin([Buffer.from('{"TOKEN":"value"}'.padEnd(64 * 1024))]);
  const result = await runCliCapture(['replay', 'flow.ad', '--env-stdin', '--json'], {
    cwd: createReplay(),
    defaultResponse: { ok: true, data: { replayed: 1 } },
  });
  expect(result.code).toBeNull();
  expect(result.calls[0]?.flags?.replayEnv).toEqual(['TOKEN=value']);
});

test('replay refuses malformed -e assignments before reading --env-stdin', async () => {
  const stdin = pipeStdin([Buffer.from('{}')]);
  const result = await runCliCapture(
    ['replay', 'flow.ad', '--env-stdin', '-e', 'malformed-synthetic-value', '--json'],
    { cwd: createReplay() },
  );
  expect(stdin).not.toHaveBeenCalled();
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('requires valid --env');
  expect(result.stdout + result.stderr).not.toContain('malformed-synthetic-value');
  expect(result.calls).toHaveLength(0);
});

test('replay --env-stdin refuses overlapping -e keys without echoing them or their values', async () => {
  pipeStdin([Buffer.from(JSON.stringify({ PRIVATE_TOKEN: secret }))]);
  const result = await runCliCapture(
    ['replay', 'flow.ad', '--env-stdin', '--env', 'PRIVATE_TOKEN=argv-value', '--json'],
    { cwd: createReplay() },
  );
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('conflicts with --env');
  expect(result.stdout + result.stderr).not.toMatch(/synthetic-secret|PRIVATE_TOKEN|argv-value/);
  expect(result.calls).toHaveLength(0);
});

test('replay --env-stdin sanitizes errors opening stdin', async () => {
  vi.spyOn(process, 'stdin', 'get').mockImplementation(() => {
    throw new Error('synthetic-secret from stdin setup');
  });
  const result = await runCliCapture(['replay', 'flow.ad', '--env-stdin', '--json'], {
    cwd: createReplay(),
  });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('Could not read stdin');
  expect(result.stdout + result.stderr).not.toContain('synthetic-secret');
  expect(result.calls).toHaveLength(0);
});

test('replay --env-stdin sanitizes errors raised by stdin', async () => {
  pipeStdin(
    (async function* () {
      yield Buffer.from('{"TOKEN":"synthetic-secret');
      throw new Error('synthetic-secret from stream');
    })(),
  );
  const result = await runCliCapture(['replay', 'flow.ad', '--env-stdin', '--json'], {
    cwd: createReplay(),
  });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('Could not read stdin');
  expect(result.stdout + result.stderr).not.toContain('synthetic-secret');
  expect(result.calls).toHaveLength(0);
});
