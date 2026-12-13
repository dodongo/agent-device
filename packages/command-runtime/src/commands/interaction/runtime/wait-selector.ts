import { AppError } from '@agent-device/kernel/errors';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import {
  annotationLocalIdentity,
  buildAncestryChain,
  buildIndexMap,
  filterIdentitySet,
  readNodeLocalIdentity,
} from '@agent-device/ad-script';
import {
  WAIT_LANDMARK_MISMATCH_REASON,
  type TargetAnnotationV1,
  type WaitLandmarkMismatchEvidence,
} from '@agent-device/contracts/replay';
import type { SelectorChainMatchList } from '@agent-device/selectors';
import {
  compileSelectorPresence,
  resolveSelectorPipeline,
} from '@agent-device/selectors/selector-pipeline';
import { SELECTOR_PIPELINE_POLICIES } from '@agent-device/selectors/selector-pipeline-policy';
import { deriveSelectorCapturePolicy } from './selector-capture-policy.ts';
import type {
  SelectorWaitOperations,
  SelectorWaitRuntime,
  WaitCommandOptions,
  WaitCommandResult,
} from './selector-wait.ts';
import { createWaitPolling, type WaitPollDeadline, waitTimeoutError } from './wait-polling.ts';

function selectorPolling<Runtime extends SelectorWaitRuntime>(
  operations: SelectorWaitOperations<Runtime>,
  runtime: Runtime,
  options: WaitCommandOptions,
  timeoutMs: number | null | undefined,
) {
  const polling = createWaitPolling(runtime, options, timeoutMs, SELECTOR_PIPELINE_POLICIES.wait);
  const capturePolicy = deriveSelectorCapturePolicy();
  const capture = () =>
    polling.capture((signal) =>
      operations.captureSnapshot(
        runtime,
        { ...options, signal },
        { updateSession: true, includeHiddenContentHints: false, ...capturePolicy },
      ),
    );
  return { polling, capture };
}

export async function waitForAll<Runtime extends SelectorWaitRuntime>(
  operations: SelectorWaitOperations<Runtime>,
  runtime: Runtime,
  options: WaitCommandOptions,
  target: Extract<WaitCommandOptions['target'], { kind: 'all' }>,
): Promise<Extract<WaitCommandResult, { kind: 'all' }>> {
  const { polling, capture } = selectorPolling(operations, runtime, options, target.timeoutMs);
  const firstMissing = compileSelectorPresence(SELECTOR_PIPELINE_POLICIES.wait, target.selectors, {
    platform: runtime.backend.platform,
  });
  let failure = 'wait all timed out';
  for (; polling.hasTimeRemaining(); await polling.sleepUntilNextPoll()) {
    const poll = await capture();
    if (poll.timedOut) throw waitTimeoutError(failure, polling, poll.deadline);
    if (!poll.value) continue;
    const missing = firstMissing(poll.value.snapshot.nodes);
    if (!missing)
      return { kind: 'all', waitedMs: polling.waitedMs(), captures: polling.captureCount() };
    failure = `wait all timed out, missing selector: ${missing}`;
  }
  throw waitTimeoutError(failure, polling, undefined);
}

export async function waitForSelector<Runtime extends SelectorWaitRuntime>(
  operations: SelectorWaitOperations<Runtime>,
  runtime: Runtime,
  options: WaitCommandOptions,
  target: Extract<WaitCommandOptions['target'], { kind: 'selector' }>,
): Promise<Extract<WaitCommandResult, { kind: 'selector' }>> {
  const { polling, capture } = selectorPolling(operations, runtime, options, target.timeoutMs);
  // ADR 0012 / #1349: the LAST poll whose capture matched the recorded
  // selector without any match carrying the recorded landmark identity. A
  // transient same-selector impostor (the previous screen mid-transition)
  // must not abort a wait whose job is to wait through it, so the loop keeps
  // polling; only the deadline turns this into the fail-closed refusal.
  let landmarkMismatch: WaitLandmarkMismatchEvidence | undefined;
  let deadline: WaitPollDeadline | undefined;
  for (; polling.hasTimeRemaining(); await polling.sleepUntilNextPoll()) {
    const poll = await capture();
    if (poll.timedOut) {
      deadline = poll.deadline;
      break;
    }
    if (!poll.value) continue;
    const { nodes } = poll.value.snapshot;
    const matchList = await resolveSelectorPipeline(
      SELECTOR_PIPELINE_POLICIES.wait,
      nodes,
      target.selector,
      { platform: runtime.backend.platform },
    );
    if (!('matchedNodes' in matchList)) continue;
    const landmark = resolveLandmarkMatch(nodes, matchList, target.recordedLandmark);
    if (landmark.kind === 'satisfied') {
      return {
        kind: 'selector',
        selector: matchList.selector,
        waitedMs: polling.waitedMs(),
        node: landmark.node,
        preActionNodes: nodes,
      };
    }
    landmarkMismatch = landmark.evidence;
  }
  if (deadline !== 'capture-stalled' && landmarkMismatch) {
    // The refusal keeps the poll evidence a plain timeout would carry, including a runner
    // restart on the final poll: the mismatch is the verdict, not the whole story of the wait.
    throw new AppError(
      'COMMAND_FAILED',
      `wait matched selector ${target.selector} but no candidate carried the recorded landmark identity`,
      {
        reason: WAIT_LANDMARK_MISMATCH_REASON,
        ...polling.failureEvidence(),
        ...landmarkMismatch,
      },
    );
  }
  throw waitTimeoutError(`wait timed out for selector: ${target.selector}`, polling, deadline);
}

type LandmarkMatchOutcome =
  | { kind: 'satisfied'; node: SnapshotNode }
  | { kind: 'identity-mismatch'; evidence: WaitLandmarkMismatchEvidence };

/**
 * #1349 landmark check: the wait is satisfied when SOME selector match
 * carries the recorded identity (local identity + leaf-anchored ancestry
 * prefix). Positional disambiguation signals are deliberately not consulted —
 * a destination guard proves the landmark exists on the ready screen, not
 * that it kept its list position.
 */
function resolveLandmarkMatch(
  nodes: SnapshotNode[],
  matchList: SelectorChainMatchList,
  recorded: TargetAnnotationV1 | undefined,
): LandmarkMatchOutcome {
  const firstMatch = matchList.matchedNodes[0]!;
  if (!recorded) return { kind: 'satisfied', node: firstMatch };
  const byIndex = buildIndexMap(nodes);
  const identitySet = filterIdentitySet(
    matchList.matchedNodes,
    byIndex,
    annotationLocalIdentity(recorded),
    recorded.ancestry,
  );
  const member = identitySet[0];
  if (member) return { kind: 'satisfied', node: member };
  return {
    kind: 'identity-mismatch',
    evidence: {
      matchCount: matchList.matchedNodes.length,
      observed: readNodeLocalIdentity(firstMatch),
      observedAncestry: buildAncestryChain(
        firstMatch,
        byIndex,
        Math.max(recorded.ancestry.length, 1),
      ).chain,
    },
  };
}
