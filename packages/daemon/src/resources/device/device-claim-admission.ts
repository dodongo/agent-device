import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import type { DeviceClaimPolicy } from '@agent-device/command-registry/types';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { deviceClaimConflictError } from './device-claim-conflict.ts';
import { deviceClaimRuleForOwner } from './device-claim-rule.ts';
import {
  abandonDeviceClaim,
  acquireTransientDeviceClaim,
  clearDeviceClaim,
  type DeviceClaim,
  type DeviceClaimReconciler,
  type DeviceClaimSessionOwnership,
} from '@agent-device/daemon-contracts/device-claims';

/**
 * The #1320 claim gate a request passes on its way from a device binding to
 * device operations. The device-claim rule of the admitted owner decides what
 * happens here, under every policy: an ordinary owner takes a transient claim
 * only when the executing command's declared {@link DeviceClaimPolicy} is
 * `transient-exclusive`; a provider owner takes nothing.
 *
 * `admit` is called once per device binding by the request runtime bindings,
 * which is where per-device deduplication already lives. A command handler has no other way to obtain
 * device operations, so a handler cannot forget any of this. Two daemon-owned
 * recovery paths do bind outside the seam and are the known gap:
 * application-lifecycle-recovery.ts (ordinary intent, daemon shutdown) and
 * durable-capture-runtime-recovery.ts (exact-owner intent read back from a
 * durable envelope).
 */
export type DeviceClaimAdmission = AsyncDisposable &
  Readonly<{
    /** Throws `DEVICE_IN_USE` when a foreign live claim owns the device. */
    admit(device: DeviceInfo, owner: RuntimeOwnerRef): Promise<void>;
  }>;

export function createDeviceClaimAdmission(params: {
  policy: DeviceClaimPolicy;
  command: string;
  /**
   * The session this request runs in, which is the only session whose own claim
   * covers a `transient-exclusive` command. Sessions of one daemon are separate
   * device owners (#3345), so the request's routed session address — not the
   * daemon's process identity — is what admission compares a held claim against.
   * Session equality alone is not ownership: {@link ownsSessionClaim} decides it.
   */
  session: string;
  workspace: string;
  /**
   * Whether this request owns an open-session claim recorded under its session. The claim layer
   * cannot reach session routing, which owns that rule, so the composition root hands it over.
   */
  ownsSessionClaim: (claim: DeviceClaim) => boolean;
  stateDir: string;
  env: EnvMap;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
}): DeviceClaimAdmission {
  // The caller admits once per device binding, so this only has to remember what
  // it took in order to give it back.
  const acquired: DeviceClaimSessionOwnership[] = [];

  /**
   * Only `transient-exclusive` writes the claim store here: `observe`/`require-owner` never do,
   * and `acquire-session`/`release-session` own the session claim through the open and close
   * lifecycles instead.
   */
  async function admitOrdinaryOwner(device: DeviceInfo): Promise<void> {
    if (params.policy !== 'transient-exclusive') return;
    const result = await acquireTransientDeviceClaim({
      device,
      command: params.command,
      coveredBySession: params.session,
      coveredClaimIsOwnedByRequest: params.ownsSessionClaim,
      workspace: params.workspace,
      stateDir: params.stateDir,
      env: params.env,
      reconcileOrphanedDeviceClaim: params.reconcileOrphanedDeviceClaim,
    });
    if (result.status === 'acquired') {
      acquired.push(result.ownership);
      return;
    }
    if (result.status === 'conflict') {
      // A command-scoped claim this request took for this device covers a re-bind of
      // it; the same claim seen by any other request is a live owner.
      const held = result.conflict.claim;
      if (held && acquired.some((ownership) => ownership.ownerToken === held.ownerToken)) return;
      throw deviceClaimConflictError(device, result.conflict);
    }
  }

  return {
    admit: async (device, owner) => {
      switch (deviceClaimRuleForOwner(owner)) {
        case 'none':
          return;
        case 'ordinary':
          return await admitOrdinaryOwner(device);
      }
    },
    [Symbol.asyncDispose]: async () => {
      for (const ownership of acquired.splice(0)) {
        try {
          await clearDeviceClaim(ownership, params.env);
        } catch (error) {
          emitDiagnostic({
            level: 'error',
            phase: 'transient_device_claim_release_failed',
            data: {
              command: params.command,
              deviceKey: ownership.deviceKey,
              error: error instanceof Error ? error.message : String(error),
            },
          });
          // A live record whose unlink failed would refuse this session's own next
          // command, so it must not stay live: abandoned means "holds it for nobody",
          // which the next acquire supersedes.
          try {
            await abandonDeviceClaim(ownership, params.env);
          } catch (abandonError) {
            emitDiagnostic({
              level: 'error',
              phase: 'transient_device_claim_abandon_failed',
              data: {
                command: params.command,
                deviceKey: ownership.deviceKey,
                error: abandonError instanceof Error ? abandonError.message : String(abandonError),
              },
            });
          }
        }
      }
    },
  };
}
