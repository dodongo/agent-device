import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { annotateCoveredSnapshotNodes } from './snapshot-occlusion.ts';

type Frame = [x: number, y: number, width: number, height: number];
type Row = [
  index: number,
  parentIndex: number | undefined,
  type: string,
  role: string | undefined,
  label: string | undefined,
  frame: Frame,
];

test.for([
  {
    name: 'floating tab layout host',
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    host: [0, 62, 402, 812],
    bar: [16, 785, 370, 56],
    covers: [undefined, 'Tab bar'],
  },
  {
    name: 'floating tab layout host behind a dialog in another window',
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    host: [0, 62, 402, 812],
    bar: [16, 785, 370, 56],
    overlayWindow: true,
    covers: ['Confirmation', 'Tab bar'],
  },
  {
    name: 'floating tab layout host with a role-only tab bar',
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    host: [0, 62, 402, 812],
    bar: [16, 785, 370, 56],
    roleOnly: true,
    covers: [undefined, 'Tab bar'],
  },
  {
    name: 'lower sheet behind another floating tab layout host',
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    host: [0, 62, 402, 812],
    bar: [16, 785, 370, 56],
    stacked: true,
    covers: ['Toolbar', 'Toolbar'],
  },
  {
    name: 'ordinary toolbar',
    type: 'Toolbar',
    role: 'UIToolbar',
    host: [0, 62, 402, 812],
    bar: [16, 785, 370, 56],
    covers: ['Toolbar', 'Toolbar'],
  },
  {
    name: 'sheet',
    type: 'Sheet',
    role: '_UIFloatingBarContainerView',
    host: [0, 62, 402, 812],
    bar: [16, 785, 370, 56],
    covers: ['Toolbar', 'Toolbar'],
  },
  {
    name: 'narrow toolbar with a tab bar',
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    host: [240, 62, 162, 812],
    bar: [248, 785, 146, 56],
    covers: ['Toolbar', 'Toolbar'],
  },
  {
    name: 'floating toolbar with a tab bar outside the bottom strip',
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    host: [0, 62, 402, 812],
    bar: [16, 175, 370, 56],
    covers: ['Toolbar', 'Toolbar'],
  },
  {
    name: 'floating toolbar with a tab bar in another window',
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    host: [0, 62, 402, 812],
    bar: [0, 786, 402, 88],
    tabWindow: true,
    covers: ['Toolbar', 'Toolbar'],
  },
  {
    name: 'floating toolbar that follows the tab bar',
    type: 'Toolbar',
    role: '_UIFloatingBarContainerView',
    host: [0, 62, 402, 812],
    bar: [0, 786, 402, 88],
    tabFirst: true,
    covers: ['Toolbar', 'Toolbar'],
  },
] satisfies {
  name: string;
  type: string;
  role: string;
  host: Frame;
  bar: Frame;
  overlayWindow?: boolean;
  tabWindow?: boolean;
  tabFirst?: boolean;
  roleOnly?: boolean;
  stacked?: boolean;
  covers: [string | undefined, string | undefined];
}[])(
  'annotateCoveredSnapshotNodes: classify coverage from $name',
  ({ type, role, host, bar, overlayWindow, tabWindow, tabFirst, roleOnly, stacked, covers }) => {
    const rows: Row[] = [
      [0, undefined, 'Application', 'UIApplication', undefined, [0, 0, 402, 874]],
      [1, 0, 'Window', 'UIWindow', undefined, [0, 0, 402, 874]],
      [2, 1, 'Other', 'UIView', undefined, [0, 0, 402, 874]],
      [3, 2, 'Button', 'UIButton', 'Open', [273, 72, 73, 32]],
      [4, 2, 'Button', 'UIButton', 'Show details', [273, 797, 73, 32]],
    ];
    const tabs: Row[] = [
      [
        6,
        tabWindow ? 0 : 1,
        tabWindow ? 'Window' : 'Other',
        undefined,
        undefined,
        [0, 0, 402, 874],
      ],
      [7, 6, roleOnly ? 'Other' : 'TabBar', 'UITabBar', 'Tab bar', bar],
    ];
    if (tabFirst) rows.push(...tabs);
    rows.push([5, 1, type, role, 'Toolbar', host]);
    if (stacked) rows.push([8, 1, type, role, 'Upper', [0, 65, 402, 809]]);
    if (!tabFirst) rows.push(...tabs);
    if (overlayWindow) {
      rows.push(
        [9, 0, 'Window', 'UIWindow', undefined, [0, 0, 402, 874]],
        [10, 9, 'Dialog', 'UIAlertController', 'Confirmation', [200, 70, 180, 120]],
      );
    }

    const byIndex = new Map(rows.map((row) => [row[0], row]));
    const annotated = annotateCoveredSnapshotNodes(
      rows.map(
        ([index, parentIndex, type, role, label, [x, y, width, height]]): RawSnapshotNode => {
          let depth = 0;
          let parent = parentIndex;
          while (parent !== undefined) {
            depth++;
            parent = byIndex.get(parent)?.[1];
          }
          return {
            index,
            parentIndex,
            depth,
            type,
            role,
            label,
            hittable: true,
            rect: { x, y, width, height },
          };
        },
      ),
      {
        producer: 'simulator-ax-bridge',
      },
    );
    for (const [offset, cover] of covers.entries()) {
      const target = annotated[3 + offset];
      assert.equal(target?.interactionBlocked, cover ? 'covered' : undefined);
      assert.equal(target?.coveredBy?.label, cover);
    }
  },
);
