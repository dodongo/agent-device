import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseReplayOpenFlags } from '../open-script.ts';
import { formatPortableActionLine } from '../script-formatting.ts';
import { parseReplayScriptDetailed } from '../script.ts';
import { buildReplayVarScope, resolveReplayAction } from '../vars.ts';

test.each([
  { args: ['--surface'] },
  { args: ['--surface', 'unknown'] },
  { args: ['--surface', '--relaunch'] },
])('open replay refuses malformed surface arguments $args', ({ args }) => {
  assert.throws(() => parseReplayOpenFlags(args), { code: 'INVALID_ARGS' });
});

test('parseReplayOpenFlags preserves ordered launch argument tokens and other open flags', () => {
  assert.deepEqual(
    parseReplayOpenFlags([
      'com.example.app',
      '--launch-args=-SomeKey',
      '--launch-args',
      '-value',
      '--launch-args',
      '--es',
      '--launch-args',
      '  two words  ',
      '--launch-args=--relaunch',
      '--launch-args=',
      '--launch-args',
      '',
      '--no-snapshot',
      '--platform',
      'android',
    ]),
    {
      positionals: ['com.example.app'],
      flags: {
        launchArgs: ['-SomeKey', '-value', '--es', '  two words  ', '--relaunch', '', ''],
        snapshot: false,
      },
      runtime: { platform: 'android' },
    },
  );
});

test.each([
  { args: ['--launch-args'] },
  { args: ['--launch-args', '--launch-args=next'] },
  { args: ['--launch-args', '--relaunch'] },
  { args: ['--launch-args', '--platform', 'ios'] },
  { args: ['--launch-args', '--foreground'] },
])('parseReplayOpenFlags rejects a missing launch argument before $args', ({ args }) => {
  assert.throws(() => parseReplayOpenFlags(args), {
    code: 'INVALID_ARGS',
    message: 'Flag --launch-args requires a value.',
  });
});

test('parseReplayScriptDetailed preserves quoted launch arguments until interpolation', () => {
  const { actions } = parseReplayScriptDetailed(
    `open com.example.app --launch-args=-SomeKey --launch-args '\${VALUE}' "--launch-args=two words" --launch-args "  three words  "`,
  );
  const [action] = actions;
  assert.ok(action);
  assert.deepEqual(action.flags.launchArgs, [
    '-SomeKey',
    '${VALUE}',
    'two words',
    '  three words  ',
  ]);

  const loc = { file: 'test.ad', line: 1 };
  const scope = buildReplayVarScope({ fileEnv: { VALUE: '--relaunch --platform ios' } });
  const resolved = resolveReplayAction(action, scope, loc);
  assert.deepEqual(resolved.flags, {
    launchArgs: ['-SomeKey', '--relaunch --platform ios', 'two words', '  three words  '],
  });
  assert.throws(() => resolveReplayAction(action, buildReplayVarScope({}), loc), {
    code: 'INVALID_ARGS',
    message: 'Unresolved variable ${VALUE} at test.ad:1.',
  });
  assert.equal(formatPortableActionLine(resolved), 'open "com.example.app"');
});
