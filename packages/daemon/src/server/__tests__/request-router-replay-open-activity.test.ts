import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { dispatchApplicationLifecycleEffect } from '../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import { fakeCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';
import { replayScriptSourceBundleFor } from '../../__tests__/support/replay-script-source-fixture.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import {
  createRequestHandler,
  lifecycleDeviceRuntimeGateway,
} from '../../__tests__/support/test-device-runtime-gateway.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';

const DEVICE: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Test emulator',
  kind: 'emulator',
  booted: true,
};
const APP = 'com.example.app';
const ACTIVITY = 'com.example.app/com.example.app.Launcher';

test.each(['authored', 'recorded'] as const)(
  'daemon relaunches an explicit Android activity from a %s .ad script',
  async (source) => {
    const root = mkdtempForTestSync('agent-device-replay-open-activity-');
    const flow = path.join(root, 'flow.ad');
    const handler = createRequestHandler({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      logPath: path.join(root, 'daemon.log'),
      token: 'test-token',
      sessionStore: makeSessionStore('agent-device-replay-open-activity-store-'),
      leaseRegistry: new LeaseRegistry(),
      deviceInventoryGateways: createTestDeviceInventoryGateways({ local: async () => [DEVICE] }),
      deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
      trackDownloadableArtifact: () => 'artifact-id',
    });
    const request = { token: 'test-token', session: 'default' };
    if (source === 'recorded') {
      await expect(
        handler({
          ...request,
          command: 'open',
          positionals: [APP],
          flags: { platform: 'android', activity: ACTIVITY, relaunch: true, saveScript: flow },
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        handler({ ...request, command: 'close', positionals: [] }),
      ).resolves.toMatchObject({ ok: true });
      expect(fs.readFileSync(flow, 'utf8')).toContain(`--activity "${ACTIVITY}"`);
    } else {
      fs.writeFileSync(flow, `open ${APP} --platform android --activity ${ACTIVITY} --relaunch\n`);
    }

    dispatchApplicationLifecycleEffect.mockClear();
    await expect(
      handler({
        ...request,
        command: 'replay',
        positionals: [flow],
        flags: { replayScriptSource: replayScriptSourceBundleFor(flow) },
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(
      dispatchApplicationLifecycleEffect.mock.calls.slice(0, 2).map(([, command]) => command),
    ).toEqual(['close', 'open']);
    expect(dispatchApplicationLifecycleEffect).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ platform: 'android' }),
      'open',
      [APP],
      undefined,
      expect.objectContaining({ activity: ACTIVITY }),
    );
  },
);
