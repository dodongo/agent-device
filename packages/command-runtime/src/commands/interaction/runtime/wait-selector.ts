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
import { resolveSelectorPipeline } from '@agent-device/selectors/selector-pipeline';
import { SELECTOR_PIPELINE_POLICIES } from '@agent-device/selectors/selector-pipeline-policy';
import { deriveSelectorCapturePolicy } from './selector-capture-policy.ts';
import type {
  SelectorWaitOperations,
  SelectorWaitRuntime,
  WaitCommandOptions,
  WaitCommandResult,
} from './selector-wait.ts';
import { createWaitPolling, type WaitPollDeadline, waitTimeoutError } from './wait-polling.ts';

export async function waitForSelector<Runtime extends SelectorWaitRuntime>(
  operations: SelectorWaitOperations<Runtime>,
  runtime: Runtime,
  options: WaitCommandOptions,
  target: Extract<WaitCommandOptions['target'], { kind: 'selector' | 'all' }>,
): Promise<Extract<WaitCommandResult, { kind: 'selector' | 'all' }>> {
  const polling = createWaitPolling(
    runtime,
    options,
    target.timeoutMs,
    SELECTOR_PIPELINE_POLICIES.wait,
  );
  const capturePolicy = deriveSelectorCapturePolicy();
  let groupFailure = 'wait all timed out';
  // ADR 0012 / #1349: the LAST poll whose capture matched the recorded
  // selector without any match carrying the recorded landmark identity. A
  // transient same-selector impostor (the previous screen mid-transition)
  // must not abort a wait whose job is to wait through it, so the loop keeps
  // polling; only the deadline turns this into the fail-closed refusal.
  let landmarkMismatch: WaitLandmarkMismatchEvidence | undefined;
  let deadline: WaitPollDeadline | undefined;
  for (; polling.hasTimeRemaining(); await polling.sleepUntilNextPoll()) {
    // Presence-only poll: skip scroll-hint derivation (#1270), same as waitForFindMatch.
    const poll = await polling.capture(async (signal) => {
      const {
        snapshot: { nodes },
      } = await operations.captureSnapshot(
        runtime,
        { ...options, signal },
        { updateSession: true, includeHiddenContentHints: false, ...capturePolicy },
      );
      if (target.kind === 'all') {
        for (const selector of target.selectors) {
          const outcome = await resolveSelectorPipeline(
            SELECTOR_PIPELINE_POLICIES.wait,
            nodes,
            selector,
            { platform: runtime.backend.platform },
          );
          if (!('matchedNodes' in outcome))
            return { failure: `wait all timed out, missing selector: ${selector}` };
        }
      }
      return { nodes };
    });
    if (poll.timedOut) {
      deadline = poll.deadline;
      break;
    }
    groupFailure = poll.value?.failure ?? groupFailure;
    if (!poll.value?.nodes) continue;
    const { nodes } = poll.value;
    if (target.kind === 'all') {
      return { kind: 'all', waitedMs: polling.waitedMs(), captures: polling.captureCount() };
    }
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
  if (target.kind === 'all') throw waitTimeoutError(groupFailure, polling, deadline);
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
