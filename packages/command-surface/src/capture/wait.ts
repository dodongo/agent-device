import type { CliFlags } from '@agent-device/contracts/command';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { MAX_ARMABLE_WAIT_WINDOW_MS } from '@agent-device/command-registry/timeout-policy';
import type { WaitCommandOptions } from '@agent-device/contracts/client';
import {
  parseWaitAllInput,
  parseWaitPositionals,
  waitBudgetRefusal,
} from '@agent-device/command-registry/wait-positionals';
import type { WaitParsed } from '@agent-device/command-registry/wait-positionals';
import { SELECTOR_SNAPSHOT_FLAGS } from '@agent-device/command-registry/flag-groups';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import { AppError } from '@agent-device/kernel/errors';
import { isValidSelectorExpression } from '@agent-device/selectors';
import {
  booleanField,
  constSchema,
  enumField,
  integerField,
  numberSchema,
  objectSchema,
  stringArrayField,
  stringField,
  stringSchema,
} from '../command-input.ts';
import { optionalEnum } from '../input-readers.ts';
import {
  direct,
  optionalNumber,
  selectionOptionsFromFlags,
  selectorSnapshotOptionsFromFlags,
} from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import type { JsonSchema } from '../command-contract.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import { WAIT_KIND_VALUES } from './wait-command-contract.ts';
import { absenceCaptureOptionRefusal } from '@agent-device/selectors/absence-observation';
import { absenceCaptureOptionError } from '@agent-device/selectors/absence-observation-errors';

const WAIT_COMMAND_NAME = 'wait';

/**
 * This family's advertised MCP `outputSchema`, keyed by daemon command name and projected into
 * the command map by `command-output-schemas.ts`. Non-strict like every other entry: no
 * `additionalProperties: false`, so additive response fields keep validating. `wait` does not
 * carry the post-action observation trait (#1652): its descriptor declares no post-action
 * observation, so no settle-graft copy applies here.
 */
export const WAIT_COMMAND_OUTPUT_SCHEMAS = {
  // packages/contracts/src/wait.ts — compact public daemon projection.
  wait: objectSchema(
    {
      waitedMs: numberSchema(),
      kind: constSchema('selector'),
      text: stringSchema(),
      selector: stringSchema(),
      captures: numberSchema(),
      nodeCount: numberSchema(),
      hint: stringSchema(),
      warning: stringSchema(),
    },
    ['waitedMs'],
  ),
} satisfies Pick<Record<keyof CommandResultMap, JsonSchema>, 'wait'>;

const waitCommandDescription = `Wait for a duration, text, ref, selector, strict absence (zero selector matches), or a stable UI (quiet for the requested interval). With all, every selector must match in the same snapshot within one shared timeout. Text matches a label, identifier, or value, excluding editable values and labels that repeat them. Use wait instead of polling with snapshot. Fixed waits and explicit timeouts can be at most ${MAX_ARMABLE_WAIT_WINDOW_MS} ms.`;

const waitCommandMetadata = defineFieldCommandMetadata(WAIT_COMMAND_NAME, waitCommandDescription, {
  kind: enumField(WAIT_KIND_VALUES),
  durationMs: integerField(),
  text: stringField(),
  ref: stringField(),
  selector: stringField(),
  all: stringArrayField('Two to 32 selector expressions that must all match in the same snapshot.'),
  absent: stringField(),
  stable: booleanField(),
  quietMs: integerField(),
  timeoutMs: integerField(),
  depth: integerField(),
  scope: stringField(),
  raw: booleanField(),
});

const waitCliSchema = {
  usageOverride:
    'wait <ms>|text <text>|@ref|<selector>|all <selector> <selector> [<selector>...] [timeoutMs]|absent <selector> [timeoutMs]|stable [quietMs] [timeoutMs]',
  usageFlags: [],
  positionalArgs: ['durationOrSelector', 'timeoutMs?'],
  allowsExtraPositionals: true,
  allowedFlags: [...SELECTOR_SNAPSHOT_FLAGS],
} as const;

export const waitCliReader: CliReader = (positionals, flags) =>
  readWaitOptionsFromPositionals(positionals, flags);

export const waitDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.wait, (input) => {
  const refusal = waitBudgetRefusal(input.durationMs) ?? waitBudgetRefusal(input.timeoutMs);
  if (refusal) throw new AppError('INVALID_ARGS', refusal.message);
  return waitPositionals(input as WaitCommandOptions);
});

export const waitCommandFacet = defineCommandFacet({
  name: WAIT_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Wait for a duration, text, selectors, strict absence, or stable UI',
    searchHint: 'disappear sleep assert visible',
    refusedFlagHints: {
      timeoutMs:
        'Put the timeout in milliseconds after the wait target, as in wait text OTP 20000.',
    },
    cliDetail: `Use wait text 0042 to match the text "0042". Add a timeout after the text, for example wait text 0042 2500. The text wait matches a substring. In .ad scripts, wait text @e12-s3 searches for the full string, while wait @e12-s3 replays against @e12. To wait for exact text to disappear, use a selector such as wait absent 'text="Refreshing content"'. Use wait all 'role=button label="Save"' 'label="Ready"' 1500 to wait for 2 to 32 separate selector expressions to match in the same snapshot with one shared timeout. Use wait text for literal text starting with all if it looks like a selector group. The wait stable durations are nonnegative milliseconds: in wait stable 500 2000, the quiet window is 500 ms and the timeout is 2000 ms.`,
  },
  metadata: waitCommandMetadata,
  run: (client, input) => client.command.wait(waitInputToOptions(input)),
  cliSchema: waitCliSchema,
  cliReader: waitCliReader,
  daemonWriter: waitDaemonWriter,
});

function waitInputToOptions(input: Record<string, unknown>): WaitCommandOptions {
  const kind = optionalEnum(input, 'kind', WAIT_KIND_VALUES);
  if (kind !== undefined && (kind === 'all') !== (input.all !== undefined)) {
    throw new AppError('INVALID_ARGS', 'Wait kind and target must agree for wait all.');
  }
  const options = { ...input };
  delete options.kind;
  return options as WaitCommandOptions & { kind?: never };
}

function readWaitOptionsFromPositionals(
  positionals: string[],
  flags: CliFlags,
): WaitCommandOptions {
  const parsed = parseWaitPositionals(positionals);
  if (!parsed) {
    throw new AppError(
      'INVALID_ARGS',
      'wait requires <ms>, text <text>, @ref, <selector> [timeoutMs], all <selector> <selector> [<selector>...] [timeoutMs], absent <selector> [timeoutMs], or stable [quietMs] [timeoutMs].',
    );
  }
  const base = {
    ...selectionOptionsFromFlags(flags),
    ...selectorSnapshotOptionsFromFlags(flags),
  };
  switch (parsed.kind) {
    case 'all':
      return { ...base, all: parsed.selectors, ...readTimeoutOption(parsed.timeoutMs) };
    case 'absent':
      return readAbsentWaitOptions(base, parsed);
    case 'sleep':
      return { ...base, durationMs: parsed.durationMs };
    case 'text':
      return readTextWaitOptions(base, parsed);
    case 'ref':
      return { ...base, ref: parsed.rawRef, ...readTimeoutOption(parsed.timeoutMs) };
    case 'stable':
      return {
        ...base,
        stable: true,
        ...readQuietOption(parsed.quietMs),
        ...readTimeoutOption(parsed.timeoutMs),
      };
    case 'invalid':
      throw new AppError('INVALID_ARGS', parsed.message);
    case 'selector':
      return {
        ...base,
        selector: parsed.selectorExpression,
        ...readTimeoutOption(parsed.timeoutMs),
      };
    default:
      return assertNever(parsed);
  }
}

type WaitCliBaseOptions = ReturnType<typeof selectionOptionsFromFlags> &
  ReturnType<typeof selectorSnapshotOptionsFromFlags>;

function readAbsentWaitOptions(
  base: WaitCliBaseOptions,
  parsed: Extract<WaitParsed, { kind: 'absent' }>,
): WaitCommandOptions {
  const refusedOption = absenceCaptureOptionRefusal(base);
  if (refusedOption) throw absenceCaptureOptionError(refusedOption, 'wait');
  return {
    ...base,
    absent: parsed.selectorExpression,
    ...readTimeoutOption(parsed.timeoutMs),
  };
}

function readTextWaitOptions(
  base: WaitCliBaseOptions,
  parsed: Extract<WaitParsed, { kind: 'text' }>,
): WaitCommandOptions {
  if (!parsed.text) throw new AppError('INVALID_ARGS', 'wait requires text.');
  return { ...base, text: parsed.text, ...readTimeoutOption(parsed.timeoutMs) };
}

const WAIT_TARGET_KEYS = [
  'durationMs',
  'text',
  'ref',
  'selector',
  'all',
  'absent',
  'stable',
] as const;

// fallow-ignore-next-line complexity
function waitPositionals(options: WaitCommandOptions): string[] {
  const targets = WAIT_TARGET_KEYS.filter((key) => options[key] !== undefined);
  if (targets.length !== 1) {
    throw new AppError(
      'INVALID_ARGS',
      'wait command requires exactly one of durationMs, text, ref, selector, all, absent, or stable.',
    );
  }
  if (options.all !== undefined) {
    const parsed = parseWaitAllInput(options.all, options.timeoutMs);
    if (parsed.kind === 'invalid') throw new AppError('INVALID_ARGS', parsed.message);
    return ['all', ...parsed.selectors, ...optionalNumber(parsed.timeoutMs ?? undefined)];
  }
  if (options.durationMs !== undefined) return [String(options.durationMs)];
  const timeout = optionalNumber(options.timeoutMs);
  if (options.text !== undefined) return ['text', options.text, ...timeout];
  if (options.ref !== undefined) return [options.ref, ...timeout];
  if (options.absent !== undefined) {
    const refusedOption = absenceCaptureOptionRefusal(options);
    if (refusedOption) throw absenceCaptureOptionError(refusedOption, 'wait');
    if (!isValidSelectorExpression(options.absent)) {
      throw new AppError('INVALID_ARGS', `Invalid wait absent selector: ${options.absent}`);
    }
    return ['absent', options.absent, ...timeout];
  }
  if (options.stable !== undefined) {
    const quiet = optionalNumber(options.quietMs);
    if (quiet.length === 0 && timeout.length > 0) {
      throw new AppError('INVALID_ARGS', 'wait stable requires quietMs before timeoutMs.');
    }
    return ['stable', ...quiet, ...timeout];
  }
  const selector = options.selector;
  if (!isValidSelectorExpression(selector)) {
    throw new AppError('INVALID_ARGS', `Invalid wait selector: ${selector}`);
  }
  return [selector, ...timeout];
}

function readTimeoutOption(timeoutMs: number | null): { timeoutMs?: number } {
  return timeoutMs === null ? {} : { timeoutMs };
}

function readQuietOption(quietMs: number | null): { quietMs?: number } {
  return quietMs === null ? {} : { quietMs };
}

function assertNever(value: never): never {
  throw new Error(`Unsupported wait positional target: ${String(value)}`);
}
