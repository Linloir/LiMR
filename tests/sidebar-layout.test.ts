import { expect, test } from 'vitest';
import { reflowSidebar, sidebarEdgeFades, sidebarMotionChanges } from '../src/components/sidebar-layout';

const boxes = new Map([
  ['a', { id: 'a', top: 100, height: 80 }],
  ['b', { id: 'b', top: 194, height: 90 }],
  ['c', { id: 'c', top: 298, height: 70 }],
  ['d', { id: 'd', top: 600, height: 100 }],
]);
const items = [...boxes.values()].map(box => ({ id: box.id, anchorTop: 100, height: box.height }));

test('changing focus preserves the complete stack and its intentional gaps', () => {
  for (const box of boxes.values()) {
    expect(reflowSidebar(items, { id: box.id, top: box.top, boxes }, 14).map(item => item.anchorTop)).toEqual([100, 194, 298, 600]);
  }
});

test('expansion makes room around the pinned card and collapse restores the spacing', () => {
  const lock = { id: 'b', top: 194, boxes };
  const expanded = reflowSidebar(items.map(item => ({ ...item, height: item.height + (item.id === 'a' ? 20 : item.id === 'b' ? 60 : 0) })), lock, 14);
  expect(expanded.map(item => item.anchorTop)).toEqual([80, 194, 358, 660]);
  expect(reflowSidebar(items, lock, 14).map(item => item.anchorTop)).toEqual([100, 194, 298, 600]);
  expect(items.map(item => item.anchorTop)).toEqual([100, 100, 100, 100]);
});

test('new virtual-window items retain their source separation from an older pinned card', () => {
  const lock = { id: 'b', top: 194, boxes };
  const next = [{ id: 'b', anchorTop: 100, height: 90 }, { id: 'new', anchorTop: 10000, height: 80 }];
  expect(reflowSidebar(next, lock, 14).map(item => item.anchorTop)).toEqual([194, 10094]);
  const previous = [{ id: 'new', anchorTop: 100, height: 80 }, { id: 'b', anchorTop: 10000, height: 90 }];
  expect(reflowSidebar(previous, { ...lock, top: 10094 }, 14).map(item => item.anchorTop)).toEqual([194, 10094]);
});

const groupPoses = (top: number, height = 40, offset = 0) => new Map([['fold', { top, height, offset }]]);

test('initial placement and releasing a lock within half a pixel settle immediately', () => {
  const origins = groupPoses(20, 40, 10), targets = groupPoses(20.49, 39.51, 10.49);
  const settled = { anyMoved: false, visibleMoved: false, keepRunning: false };
  expect(sidebarMotionChanges(new Map(), targets, 0, 100)).toEqual(settled);
  expect(sidebarMotionChanges(origins, targets, 0, 100, targets)).toEqual(settled);
});

test('half a pixel of group placement, clipping or content translation counts as motion', () => {
  const origins = groupPoses(50, 40, 10);
  for (const targets of [groupPoses(49.5, 40, 10), groupPoses(50, 40.5, 10), groupPoses(50, 40, 9.5)]) {
    expect(sidebarMotionChanges(origins, targets, 40, 80)).toEqual({ anyMoved: true, visibleMoved: true, keepRunning: false });
  }
});

test('a return guards pointer entry when either end overlaps the clip', () => {
  const outside = groupPoses(81), overlapping = groupPoses(79.75);
  expect(sidebarMotionChanges(outside, overlapping, 40, 80).visibleMoved).toBe(true);
  expect(sidebarMotionChanges(overlapping, outside, 40, 80).visibleMoved).toBe(true);
});

test('offscreen motion leaves pointer entry open even with a stationary visible group', () => {
  const origins = groupPoses(50), targets = groupPoses(50);
  origins.set('above', { top: -10, height: 40, offset: 0 }); targets.set('above', { top: 0, height: 40, offset: 0 });
  origins.set('below', { top: 100, height: 40, offset: 0 }); targets.set('below', { top: 80, height: 40, offset: 0 });
  expect(sidebarMotionChanges(origins, targets, 40, 80)).toEqual({ anyMoved: true, visibleMoved: false, keepRunning: false });
  expect(sidebarMotionChanges(origins, targets, 40, 40).visibleMoved).toBe(true);
});

test('virtual membership changes keep the running frame until a shared target changes', () => {
  const origins = groupPoses(65), previous = groupPoses(100), targets = groupPoses(100.25);
  previous.set('removed', { top: 210, height: 80, offset: 0 });
  targets.set('added', { top: 290, height: 80, offset: 0 });
  expect(sidebarMotionChanges(origins, targets, 0, 200, previous)).toEqual({ anyMoved: true, visibleMoved: true, keepRunning: true });
  targets.get('fold')!.offset = .5;
  expect(sidebarMotionChanges(origins, targets, 0, 200, previous).keepRunning).toBe(false);
});

const foldedContent = {
  cards: [{ id: 'first', top: 0, height: 116 }, { id: 'middle', top: 130, height: 188 }, { id: 'last', top: 332, height: 100 }],
  contentHeight: 432,
  strongBottomFade: true,
};

test('the bottom fade clears as the expanded card reaches the window edge or ends in a gap', () => {
  const content = { ...foldedContent, activeId: 'middle' };
  for (const height of [187.75, 188, 195, 202]) {
    const pose = { top: 40, height, offset: 130 };
    expect(sidebarEdgeFades(pose, content, 0, 500).fadeBottom).toBe(0);
  }
});

test('a rail-aligned fold fades half the cut card, with a 24px limit for active cards and focused groups', () => {
  const pose = { top: 400, height: 258, offset: 0 }, clipBottom = 658 - 1e-12;
  for (const activeId of [undefined, 'first']) {
    expect(sidebarEdgeFades(pose, { ...foldedContent, activeId }, 0, clipBottom).fadeBottom).toBe(94);
  }
  expect(sidebarEdgeFades(pose, { ...foldedContent, activeId: 'middle' }, 0, clipBottom).fadeBottom).toBe(24);
  expect(sidebarEdgeFades(pose, { ...foldedContent, strongBottomFade: false }, 0, clipBottom).fadeBottom).toBe(24);
  expect(sidebarEdgeFades({ ...pose, offset: 168 }, foldedContent, 0, 700).fadeBottom).toBe(6);
});

test('viewport edges fade even in card gaps and stop at the remaining overflow', () => {
  const pose = { top: 20, height: 325.5, offset: 0 };
  expect(sidebarEdgeFades(pose, foldedContent, 140, 345)).toEqual({ start: 120, end: 325, fadeTop: 24, fadeBottom: 24 });
  expect(sidebarEdgeFades({ ...pose, height: 432 }, foldedContent, 26, 446)).toEqual({ start: 6, end: 426, fadeTop: 6, fadeBottom: 6 });
});

test('a marker inset fades the preceding card until the top edge reaches the gap or the selected card', () => {
  const pose = { top: 40, height: 188, offset: 130 };
  const content = { ...foldedContent, strongBottomFade: false, activeId: 'middle' };
  expect(sidebarEdgeFades({ ...pose, offset: pose.offset - 24 }, content, 0, 500).fadeTop).toBe(24);
  for (const offset of [116, 123, 130, 130.25]) {
    expect(sidebarEdgeFades({ ...pose, offset }, content, 0, 500).fadeTop).toBe(0);
  }
});
