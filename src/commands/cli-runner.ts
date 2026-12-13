import {
  formatCliOutput,
  type CliOutput,
  type CommandProgressState,
} from '@agent-device/command-output';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { CommandRequestResult } from '@agent-device/contracts/client';
import { readFillTextFromStdin } from './interaction/fill-text-stdin.ts';
import {
  readInputFromCli,
  runCommand,
  type AgentDeviceClient,
  type CommandName,
} from '@agent-device/command-surface';
import type { CliFlags } from '@agent-device/contracts/command';

type CliRunOptions = {
  client: AgentDeviceClient;
  command: CommandName;
  positionals: string[];
  flags: CliFlags;
  commandProgress?: CommandProgressState;
  /** The CLI run's own host environment; output formatters read styling from it (#3794). */
  env: EnvMap;
};

export async function runCliCommand(options: CliRunOptions): Promise<CommandRequestResult> {
  return (await runCliCommandWithOutput(options)).result;
}

export async function runCliCommandWithOutput(options: CliRunOptions): Promise<{
  result: CommandRequestResult;
  cliOutput?: CliOutput;
}> {
  const input = readInputFromCli(options.command, options.positionals, options.flags);
  if (options.flags.textStdin) {
    const text = await readFillTextFromStdin(process.stdin);
    registerDiagnosticSensitiveValue(text);
    input.text = text;
  }
  let requestInput = input;
  if (options.command === 'replay' && options.flags.replayEnvStdin) {
    const { readReplayEnvFromStdin } = await import('./replay-env-stdin.ts');
    requestInput = { ...input, env: await readReplayEnvFromStdin(options.flags.replayEnv ?? []) };
  }
  const result = (await runCommand(
    options.client,
    options.command,
    requestInput,
  )) as CommandRequestResult;
  return {
    result,
    cliOutput: await formatCliOutput({
      name: options.command,
      input,
      result,
      progress: options.commandProgress,
      env: options.env,
      stderrIsTTY: Boolean(process.stderr.isTTY),
    }),
  };
}
