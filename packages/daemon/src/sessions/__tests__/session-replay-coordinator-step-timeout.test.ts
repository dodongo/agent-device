import path from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
} from '@agent-device/host-kit/request';
import { createLiveTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { makeIosSession } from '../../__tests__/support/session-factories.ts';
import type { DaemonInvokeFn } from '../../core/daemon-request.ts';
import { captureSnapshotWithInteractor } from '../../core/snapshot-interactor-capture.ts';
import {
  replayScriptScene,
  SAVE_ANNOTATION,
} from './replay-target/session-replay-scenario.fixtures.ts';
import { SessionStore } from '../../core/session-store.ts';
import { runReplayForTest } from './replay-runtime/replay-command-fixture.ts';
import {
  baseReplayRequest,
  writeReplayFile,
} from './replay-runtime/session-replay-runtime.fixtures.ts';

vi.mock('../../core/snapshot-interactor-capture.ts', () => ({
  captureSnapshotWithInteractor: vi.fn().mockRejectedValue(new Error('capture unavailable')),
}));

const success = { ok: true, data: {} } as const;

function startReplay(requestId: string, lines: string[], invoke: DaemonInvokeFn) {
  const root = mkdtempForTestSync('agent-device-replay-step-timeout-');
  const sessionName = 'default';
  const sessionStore = new SessionStore(
    path.join(root, 'sessions'),
    createLiveTestHostEnvironment(),
  );
  sessionStore.publish(sessionName, makeIosSession(sessionName));
  const filePath = writeReplayFile(root, lines);
  return runReplayForTest({
    req: baseReplayRequest({ positionals: [filePath], meta: { requestId } }),
    sessionName,
    sessionStore,
    logPath: path.join(root, 'daemon.log'),
    invoke,
  });
}

test('expires a stalled middle step and does not dispatch the next step after late success', async () => {
  vi.useFakeTimers();
  const requestId = 'replay-middle-step-timeout';
  const registration = registerRequestAbort(requestId);
  const signal = registration?.controller.signal;
  const started = Promise.withResolvers<void>();
  const lateSuccess = Promise.withResolvers<typeof success>();
  const invoke = vi.fn<DaemonInvokeFn>(async (req) => {
    if (req.positionals?.[0] !== 'Middle') return success;
    started.resolve();
    return lateSuccess.promise;
  });
  try {
    const replay = startReplay(
      requestId,
      ['context stepTimeout=100', 'press "First"', 'click "Middle"', 'press "Last"'],
      invoke,
    );
    await Promise.race([started.promise, replay]);
    expect(invoke.mock.calls.map(([req]) => req.positionals?.[0])).toEqual(['First', 'Middle']);

    await vi.advanceTimersByTimeAsync(99);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const abortedAtDeadline = signal?.aborted;

    lateSuccess.resolve(success);
    await expect(replay).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'COMMAND_FAILED',
        details: { step: 2, line: 3, command: 'click', timeoutMs: 100 },
      },
    });
    expect(abortedAtDeadline).toBe(true);
    expect(invoke.mock.calls.map(([req]) => req.positionals?.[0])).toEqual(['First', 'Middle']);
  } finally {
    lateSuccess.resolve(success);
    clearRequestAbortRegistration(registration);
    vi.useRealTimers();
  }
});

test.each([
  { name: 'a fresh budget for each step', header: ['context stepTimeout=100'], delay: 75 },
  { name: 'no step deadline by default', header: [], delay: 1_000 },
])('completes two delayed steps with $name', async ({ name, header, delay }) => {
  vi.useFakeTimers();
  const requestId = `replay-${name}`;
  const registration = registerRequestAbort(requestId);
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const invoke = vi.fn<DaemonInvokeFn>(async (req) => {
    const step = req.positionals?.[0] === 'First' ? started[0] : started[1];
    const completion = new Promise<typeof success>((resolve) => {
      setTimeout(() => resolve(success), delay);
    });
    step?.resolve();
    return completion;
  });
  try {
    const replay = startReplay(requestId, [...header, 'press "First"', 'press "Last"'], invoke);
    for (const step of started) {
      await Promise.race([step.promise, replay]);
      await vi.advanceTimersByTimeAsync(delay);
    }

    await expect(replay).resolves.toMatchObject({ ok: true, data: { replayed: 2 } });
    expect(registration?.controller.signal.aborted).toBe(false);
    expect(invoke.mock.calls.map(([req]) => req.positionals?.[0])).toEqual(['First', 'Last']);
  } finally {
    clearRequestAbortRegistration(registration);
    vi.useRealTimers();
  }
});

test.each([true, false])(
  'expires during target capture backoff, pre-registered: %s',
  async (registered) => {
    vi.useFakeTimers();
    const requestId = `replay-backoff-${registered}`;
    const registration = registered ? registerRequestAbort(requestId) : undefined;
    const captured = Promise.withResolvers<void>();
    const capture = vi
      .mocked(captureSnapshotWithInteractor)
      .mockClear()
      .mockImplementationOnce(async () => {
        captured.resolve();
        return {
          backend: 'xctest',
          producer: 'apple-runner',
          nodes: [],
          quality: { state: 'sparse', backend: 'tree' },
        };
      });
    try {
      const scene = replayScriptScene('replay-backoff-', [
        'context stepTimeout=100',
        SAVE_ANNOTATION,
        'click id="save"',
        'press "Last"',
      ]);
      const replay = scene.replay({ requestId });
      await Promise.race([captured.promise, replay]);
      expect(capture).toHaveBeenCalledTimes(1);
      const settled = vi.fn();
      void replay.then(settled);
      await vi.advanceTimersByTimeAsync(99);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: false,
          error: expect.objectContaining({
            details: expect.objectContaining({
              step: 1,
              line: 3,
              command: 'click',
              timeoutMs: 100,
            }),
          }),
        }),
      );
      expect(scene.invoked).toEqual([]);
      expect(capture).toHaveBeenCalledTimes(1);
    } finally {
      clearRequestAbortRegistration(registration);
      vi.useRealTimers();
    }
  },
);
