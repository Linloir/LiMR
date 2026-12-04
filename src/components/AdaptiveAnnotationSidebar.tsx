import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from 'react';
import type { AnnotationOccurrence } from '../core';
import { useAppearance, useDocument, useIsomorphicLayoutEffect, useLocale, useRuntime, useStoreSelector, useTheme } from '../react/context';
import { createSourceRangeLookup } from '../react/source-geometry';
import { createAnnotationReferenceReader } from './annotation-reference';
import { SidebarCardBody } from './SidebarCardBody';
import { fitSidebarBoxes, foldWindowHeight, planSidebarCollapse, planSidebarCollapseSteps, reanchorSidebarPlan, type CollapsibleSidebarItem, type SidebarClusterPlan } from './sidebar-collapse';
import type { AnnotationSidebarProps } from './AnnotationSidebar';
import { isOwnedImagePreview } from './image-preview-behavior';
import { useSidebarDocumentAlignment } from './sidebar-document-alignment';
import { adjustSidebarLock, reflowSidebar, sidebarMotionChanges, type SidebarBox, type SidebarPose } from './sidebar-layout';

interface Geometry { anchors: Map<string, number>; height: number; viewportHeight: number; clipTop: number; clipBottom: number }
interface Target extends SidebarPose { contentHeight: number; bottomFade: number; cards: { id: string; top: number; height: number }[] }
interface CardLayoutLock { id: string; top: number; group: string; offset: number; boxes: ReadonlyMap<string, SidebarBox>; scrollAdjustment: number }
const sameSizes = (a: Map<string, number>, b: Map<string, number>) => a.size === b.size && [...a].every(([id, value]) => Math.abs(value - (b.get(id) ?? -Infinity)) < .5);

/** One clock for group placement, clipping and content translation. Geometry is
 * cached before the animation; frames only write transforms and clipping state,
 * with no scroll events, layout reads or React renders to feed back into hover. */
function useSidebarMotion(rail: RefObject<HTMLElement | null>, targets: Map<string, Target>, membership: string, intentKey: string, geometry: Geometry, gap: number, focusGroup: string | undefined, mode: 'locked' | 'return' | 'align', onSettled: () => void) {
  const latest = useRef({ targets, geometry, gap, focusGroup, onSettled }), previousMotion = useRef({ intentKey, membership, mode, targets });
  const frame = useRef(0), current = useRef(new Map<string, SidebarPose>());
  const nodes = useRef(new Map<string, { group: HTMLElement; viewport: HTMLElement; content: HTMLElement; cards: Map<string, HTMLElement> }>());
  const write = useCallback((poses: Map<string, SidebarPose>) => {
    const { targets, geometry, gap, focusGroup } = latest.current;
    // A card may finish measuring during a reversal. Constrain the interpolated
    // boxes too, so that new heights cannot outrun a neighbor's current pose.
    poses = new Map([...poses].map(([id, pose]) => [id, { ...pose }]));
    const entries = [...poses], pivot = Math.max(0, entries.findIndex(([id]) => id === focusGroup));
    for (let i = pivot - 1; i >= 0; i--) entries[i][1].top = Math.min(entries[i][1].top, entries[i + 1][1].top - entries[i][1].height - gap);
    for (let i = pivot + 1; i < entries.length; i++) entries[i][1].top = Math.max(entries[i][1].top, entries[i - 1][1].top + entries[i - 1][1].height + gap);
    for (const [id, pose] of poses) {
      const node = nodes.current.get(id), target = targets.get(id); if (!node || !target) continue;
      const previous = current.current.get(id);
      if (!previous || previous.top !== pose.top) node.group.style.transform = `translate3d(0,${pose.top}px,0)`;
      if (!previous || previous.height !== pose.height) node.viewport.style.height = `${pose.height}px`;
      if (!previous || previous.offset !== pose.offset) node.content.style.transform = `translate3d(0,${-pose.offset}px,0)`;
      if (node.group.dataset.ready !== 'true') node.group.dataset.ready = 'true';
      const start = Math.max(0, Math.min(pose.height, geometry.clipTop - pose.top)), end = Math.max(start, Math.min(pose.height, geometry.clipBottom - pose.top));
      const topOverflow = Math.max(0, pose.offset + start), bottomOverflow = Math.max(0, target.contentHeight - pose.offset - end);
      node.viewport.toggleAttribute('data-overflow-top', end > start && topOverflow > .5);
      node.viewport.toggleAttribute('data-overflow-bottom', end > start && bottomOverflow > .5);
      const set = (name: string, value: number) => { const css = `${value.toFixed(2)}px`; if (node.viewport.style.getPropertyValue(name) !== css) node.viewport.style.setProperty(name, css); };
      set('--limr-fade-start', start); set('--limr-fade-end', end);
      // Masks belong to the clipping window, not the moving cards. When the
      // tail comes into view, reduce the fade to the actual remaining overflow
      // instead of dimming a fully revealed item until the animation ends.
      set('--limr-fade-top', Math.min(24, topOverflow));
      set('--limr-fade-bottom', Math.min(end === pose.height ? target.bottomFade : 24, bottomOverflow));
      for (const card of target.cards) {
        const element = node.cards.get(card.id); if (!element) continue;
        const folded = card.top >= pose.offset + pose.height - 1 || card.top + card.height <= pose.offset + 1;
        if (element.hasAttribute('inert') === folded) continue;
        element.toggleAttribute('inert', folded); element.toggleAttribute('data-folded', folded);
        if (folded) element.setAttribute('aria-hidden', 'true'); else element.removeAttribute('aria-hidden');
      }
    }
    current.current = poses;
  }, []);
  useIsomorphicLayoutEffect(() => {
    const host = rail.current; if (!host) return;
    const groups = new Map<string, { group: HTMLElement; viewport: HTMLElement; content: HTMLElement; cards: Map<string, HTMLElement> }>();
    for (const group of host.querySelectorAll<HTMLElement>(':scope > .limr-sidebar-cluster')) {
      const viewport = group.firstElementChild as HTMLElement, content = viewport.firstElementChild as HTMLElement;
      groups.set(group.dataset.group!, { group, viewport, content, cards: new Map([...content.children].map(card => [(card as HTMLElement).dataset.occurrence!, card as HTMLElement])) });
    }
    nodes.current = groups;
  }, [membership, rail]);
  useIsomorphicLayoutEffect(() => {
    latest.current = { targets, geometry, gap, focusGroup, onSettled };
    const host = rail.current; if (!host) return;
    const previous = previousMotion.current;
    previousMotion.current = { intentKey, membership, mode, targets };
    if (mode === 'locked') {
      // Direct card hover/focus captures the displayed pose. Apply window-origin
      // corrections immediately rather than animating from the old coordinates.
      cancelAnimationFrame(frame.current); frame.current = 0;
      delete host.dataset.moving; delete host.dataset.returning; write(targets); return;
    }
    const sameIntentKey = previous.intentKey === intentKey;
    if (sameIntentKey && previous.membership === membership) {
      if (mode !== 'return' || !frame.current) delete host.dataset.returning;
      if (!frame.current) write(targets);
      return;
    }
    const origins = current.current;
    const runningTargets = frame.current && sameIntentKey && previous.mode === mode ? previous.targets : undefined;
    const { anyMoved, visibleMoved, keepRunning } = sidebarMotionChanges(origins, targets, geometry.clipTop, geometry.clipBottom, runningTargets);
    if (keepRunning) return;
    cancelAnimationFrame(frame.current); frame.current = 0;
    if (!anyMoved || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      delete host.dataset.moving; delete host.dataset.returning; write(targets); onSettled(); return;
    }
    // Start guarding pointer entry only when the destination changes back.
    // Leaving a marker during its reveal still allows a handoff to its card.
    host.toggleAttribute('data-returning', mode === 'return' && visibleMoved);
    const css = getComputedStyle(host).getPropertyValue('--limr-motion-slow').trim();
    const duration = Math.max(1, (parseFloat(css) || .46) * (css.endsWith('ms') ? 1 : 1000));
    const start = performance.now(); host.dataset.moving = 'true';
    const step = (now: number) => {
      const progress = Math.max(0, Math.min(1, (now - start) / duration)), eased = 1 - (1 - progress) ** 4;
      const poses = new Map<string, SidebarPose>();
      for (const [id, target] of latest.current.targets) {
        const origin = origins.get(id) ?? target;
        const height = origin.height + (target.height - origin.height) * eased;
        poses.set(id, { top: origin.top + (target.top - origin.top) * eased, height,
          offset: Math.max(0, Math.min(target.contentHeight - height, origin.offset + (target.offset - origin.offset) * eased)) });
      }
      write(poses);
      if (progress < 1) frame.current = requestAnimationFrame(step);
      else { frame.current = 0; delete host.dataset.moving; delete host.dataset.returning; latest.current.onSettled(); }
    };
    frame.current = requestAnimationFrame(step);
  }, [targets, geometry, gap, focusGroup, intentKey, membership, rail, write, mode, onSettled]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
}

function useSidebarPlans(items: readonly CollapsibleSidebarItem[], height: number, maxHeight: number, gap: number) {
  const [settled, setSettled] = useState<{ items: readonly CollapsibleSidebarItem[]; height: number; maxHeight: number; gap: number; plans: SidebarClusterPlan[] }>();
  const immediate = useMemo(() => items.length <= 32 ? planSidebarCollapse(items, height, maxHeight, gap) : undefined, [items, height, maxHeight, gap]);
  useEffect(() => {
    if (immediate) return;
    const steps = planSidebarCollapseSteps(items, height, maxHeight, gap);
    let frame = 0, cancelled = false;
    const advance = () => {
      const deadline = performance.now() + 3;
      do {
        const next = steps.next();
        if (next.done) { if (!cancelled) setSettled({ items, height, maxHeight, gap, plans: next.value }); return; }
      } while (performance.now() < deadline);
      frame = requestAnimationFrame(advance);
    };
    frame = requestAnimationFrame(advance);
    return () => { cancelled = true; cancelAnimationFrame(frame); };
  }, [items, height, maxHeight, gap, immediate]);
  return useMemo(() => immediate ?? (settled?.items === items && settled.height === height && settled.maxHeight === maxHeight && settled.gap === gap
    ? settled.plans : reanchorSidebarPlan(settled?.plans ?? [], items, maxHeight, gap)), [immediate, settled, items, height, maxHeight, gap]);
}

export function AdaptiveAnnotationSidebar({ gap = 14, renderCard, className = '', style }: AnnotationSidebarProps) {
  const runtime = useRuntime(), theme = useTheme(), appearance = useAppearance(), locale = useLocale(), document = useDocument();
  const sourceLookup = useMemo(() => createSourceRangeLookup(runtime), [runtime]);
  useEffect(() => () => sourceLookup.dispose(), [sourceLookup]);
  const decorations = useStoreSelector(runtime.decorations, value => value), interaction = useStoreSelector(runtime.interaction, value => value);
  const layout = useSyncExternalStore(runtime.layout.subscribe, runtime.layout.get, runtime.layout.get);
  const viewport = useSyncExternalStore(runtime.viewport.subscribe, runtime.viewport.get, runtime.viewport.get);
  const scrollAdjustment = useStoreSelector(runtime.layoutScrollAdjustment, value => value);
  const rail = useRef<HTMLElement>(null), cards = useRef(new Map<string, HTMLDivElement>());
  const [geometry, setGeometry] = useState<Geometry>({ anchors: new Map(), height: 0, viewportHeight: 0, clipTop: 0, clipBottom: 0 });
  const [sizes, setSizes] = useState({ preview: new Map<string, number>(), actual: new Map<string, number>() });
  const measuredSizes = useRef(sizes);
  const [pointerInRail, setPointerInRail] = useState(false);
  const [cardLock, setCardLock] = useState<CardLayoutLock | null>(null);
  const pinnedLock = useRef<CardLayoutLock | null>(null);
  const currentTargets = useRef(new Map<string, Target>());
  const deferredPointer = useRef<{ x: number; y: number } | null>(null);
  const deferredRecovery = useRef(false);
  const [alignment, setAlignment] = useState<string | null>(null), aligned = useRef(alignment), pinned = useRef<string | null>(null);
  aligned.current = alignment;
  const focused = interaction.hovered ?? interaction.active;
  const parked = focused && runtime.anchors.get(focused)?.closest('[data-window-parked]');
  const hoveringActiveMarker = interaction.hovered === interaction.active && interaction.hoverSource === 'marker';
  const focusSource = parked ? null : interaction.hovered && !hoveringActiveMarker ? interaction.hoverSource : interaction.activeSource;
  const preserveDocumentOffset = focusSource === 'marker' && !!interaction.active && interaction.activeSource === 'sidebar';
  const markerOffset = preserveDocumentOffset ? runtime.documentOffset.get() : 0;
  const storedLock = (!interaction.hovered || hoveringActiveMarker) && interaction.active && pinnedLock.current?.id === interaction.active ? pinnedLock.current : cardLock;
  const candidateLock = useMemo(() => adjustSidebarLock(storedLock, scrollAdjustment), [storedLock, scrollAdjustment]);
  const locked = (focusSource === 'sidebar' && focused === candidateLock?.id || !focused && pointerInRail) ? candidateLock : null;
  const lockCard = useCallback((id: string) => {
    // Hover reads cardLock, while an idle active card reads pinnedLock. Carry
    // that pin into hover too; cardLock may still belong to a different card.
    if (locked?.id === id) { setCardLock(locked); return locked; }
    const card = cards.current.get(id), host = rail.current, group = card?.closest<HTMLElement>('.limr-sidebar-cluster');
    if (!card || !host || !group) return;
    const origin = host.getBoundingClientRect().top;
    const boxes = new Map([...host.querySelectorAll<HTMLElement>(':scope > .limr-sidebar-cluster')].map(element => {
      const id = element.dataset.group!, box = element.getBoundingClientRect();
      return [id, { id, top: box.top - origin, height: box.height }];
    }));
    const groupId = group.dataset.group!, content = group.querySelector<HTMLElement>('.limr-sidebar-cluster-items')!;
    const offset = -new DOMMatrixReadOnly(getComputedStyle(content).transform).m42, groupTop = boxes.get(groupId)?.top;
    const planned = currentTargets.current.get(groupId)?.cards.find(item => item.id === id);
    const top = planned && groupTop !== undefined ? groupTop + planned.top - offset : card.getBoundingClientRect().top - origin;
    const lock = { id, top, group: groupId, offset, boxes, scrollAdjustment: runtime.layoutScrollAdjustment.get() };
    setCardLock(lock); return lock;
  }, [locked, runtime]);
  const hoverCard = useCallback((id: string, point?: { x: number; y: number }) => {
    // Returning cards pass under a stationary pointer. Do not pin one of those
    // transient, possibly clipped poses; re-hit-test once the return finishes.
    if (point && rail.current?.hasAttribute('data-returning')) { deferredPointer.current = point; return; }
    deferredPointer.current = null; deferredRecovery.current = false;
    lockCard(id); runtime.hover(id, 'sidebar');
  }, [lockCard, runtime]);
  const resumePointer = useCallback(() => {
    const point = deferredPointer.current; deferredPointer.current = null;
    const host = rail.current;
    if (!point || !host) return;
    const hit = window.document.elementFromPoint(point.x, point.y);
    if (!hit || !host.contains(hit)) return;
    setPointerInRail(true);
    const card = hit.closest<HTMLElement>('.limr-sidebar-card');
    if (!card || !host.contains(card) || card.hasAttribute('inert')) return;
    const box = card.getBoundingClientRect(), clip = card.closest('.limr-sidebar-cluster-list')!.getBoundingClientRect();
    if (box.top < clip.top - .5 || box.bottom > clip.bottom + .5) { deferredRecovery.current = true; return; }
    hoverCard(card.dataset.occurrence!);
  }, [hoverCard]);
  useIsomorphicLayoutEffect(() => {
    if (interaction.active && (interaction.activeSource === 'marker' || interaction.active === aligned.current)) pinned.current = interaction.active;
    else if (pinned.current !== interaction.active) pinned.current = null;
    if (interaction.hovered && interaction.hoverSource === 'marker' && !hoveringActiveMarker) { setAlignment(interaction.hovered); return; }
    // Keep a marker-revealed window while traversing its cards or their gaps.
    // Repacking it under a stationary pointer would synthesize more hovers.
    if (interaction.hoverSource === 'sidebar' || pointerInRail) return;
    if (pinned.current) { setAlignment(pinned.current); return; }
    // Allow the pointer to cross from a marker to its revealed card. Leaving
    // that card restores the original window unless a click pinned a card.
    const timer = setTimeout(() => setAlignment(null), 140); return () => clearTimeout(timer);
  }, [interaction.hovered, interaction.hoverSource, interaction.active, interaction.activeSource, hoveringActiveMarker, pointerInRail]);
  useIsomorphicLayoutEffect(() => {
    const element = rail.current; if (!element) return;
    const top = element.getBoundingClientRect().top + runtime.getContentOffset(), anchors = new Map<string, number>();
    const parked = new Set<string>(), interaction = runtime.interaction.get();
    sourceLookup.withPass(() => {
    for (const occurrence of decorations.occurrences) {
      const marker = runtime.anchors.get(occurrence.id);
      if (!marker || marker.closest('[inert]')) continue;
      if (marker.closest('[data-window-parked]')) {
        if (interaction.active === occurrence.id || interaction.hovered === occurrence.id || interaction.toolbarOccurrence === occurrence.id || interaction.editing && occurrence.annotationIds.includes(interaction.editing)) parked.add(occurrence.id);
        continue;
      }
      const rect = sourceLookup.startRect(decorations.referenceRanges.get(occurrence.id) ?? occurrence.range) ?? marker.getBoundingClientRect();
      anchors.set(occurrence.id, Math.max(0, rect.top - top));
    }
    });
    setGeometry(old => {
      // Kept-alive editors/media live outside the physical reading window.
      // Their artificial parking position must never become a card anchor.
      const next = parked.size ? new Map(anchors) : anchors;
      for (const id of parked) if (old.anchors.has(id)) next.set(id, old.anchors.get(id)!);
      return sameSizes(old.anchors, next) ? old : { ...old, anchors: next };
    });
  }, [runtime, sourceLookup, decorations, layout]);
  useIsomorphicLayoutEffect(() => {
    const element = rail.current; if (!element) return;
    const bounds = element.getBoundingClientRect(), root = runtime.configuration.get().scrollRoot, rootBounds = root?.getBoundingClientRect();
    const screenTop = window.visualViewport?.offsetTop ?? 0, screenHeight = window.visualViewport?.height ?? innerHeight;
    const clipTop = Math.max(0, Math.max(screenTop, rootBounds ? rootBounds.top + root!.clientTop : 0) - bounds.top);
    const clipBottom = Math.max(clipTop, Math.min(bounds.height, Math.min(screenTop + screenHeight, rootBounds ? rootBounds.top + root!.clientTop + root!.clientHeight : Infinity) - bounds.top));
    const viewportHeight = Math.min(screenHeight, root?.clientHeight ?? Infinity);
    setGeometry(old => old.height === bounds.height && old.viewportHeight === viewportHeight && old.clipTop === clipTop && old.clipBottom === clipBottom ? old : { ...old, height: bounds.height, viewportHeight, clipTop, clipBottom });
  }, [runtime, layout, viewport]);
  const measure = useCallback((entries?: readonly ResizeObserverEntry[]) => {
    const old = measuredSizes.current, actual = new Map(old.actual), preview = new Map(old.preview);
    const changed = entries ? new Set(entries.flatMap(entry => {
      const card = (entry.target as HTMLElement).closest<HTMLElement>('.limr-sidebar-card'); return card ? [card] : [];
    })) : new Set(cards.current.values());
    for (const id of actual.keys()) if (!cards.current.has(id)) { actual.delete(id); preview.delete(id); }
    changed.forEach(element => {
      const id = element.dataset.occurrence!;
      if (cards.current.get(id) !== element) return;
      actual.set(id, element.getBoundingClientRect().height);
      const body = element.querySelector<HTMLElement>(':scope > .limr-sidebar-card-body');
      if (!body) { preview.set(id, element.getBoundingClientRect().height); return; }
      const css = getComputedStyle(body), reference = element.querySelector<HTMLElement>('.limr-sidebar-reference');
      const heading = body.querySelector<HTMLElement>('.limr-sidebar-card-heading'), summary = body.querySelector<HTMLElement>('.limr-sidebar-preview');
      const summaryHeight = summary?.getBoundingClientRect().height ?? 0;
      preview.set(id, (reference ? reference.getBoundingClientRect().height + (parseFloat(getComputedStyle(reference).marginBottom) || 0) : 0)
        + (heading?.getBoundingClientRect().height ?? 0) + parseFloat(css.paddingTop) + parseFloat(css.paddingBottom)
        + summaryHeight + (summaryHeight && summary ? parseFloat(getComputedStyle(summary).marginTop) || 0 : 0));
    });
    const samePreview = sameSizes(old.preview, preview);
    if (sameSizes(old.actual, actual) && samePreview) return;
    const next = { actual, preview: samePreview ? old.preview : preview };
    measuredSizes.current = next; setSizes(next);
  }, []);
  const items = useMemo(() => decorations.occurrences.filter(item => geometry.anchors.has(item.id)).map(item => ({ id: item.id, anchorTop: geometry.anchors.get(item.id)!, height: sizes.preview.get(item.id) ?? 110 })).sort((a, b) => a.anchorTop - b.anchorTop), [decorations.occurrences, geometry.anchors, sizes.preview]);
  const plans = useSidebarPlans(items, geometry.height, Math.min(460, geometry.viewportHeight * .55), gap);
  const membership = plans.map(group => group.items.map(item => item.id).join(',')).join('|');
  useEffect(() => {
    const observer = new ResizeObserver(measure);
    cards.current.forEach(element => { observer.observe(element); element.querySelectorAll('.limr-sidebar-preview,.limr-sidebar-reference').forEach(child => observer.observe(child)); });
    measure(); return () => observer.disconnect();
  }, [membership, decorations, measure]);
  useEffect(() => {
    const observer = new ResizeObserver(() => runtime.requestLayout()); if (rail.current) observer.observe(rail.current);
    const dismiss = (event: PointerEvent) => {
      if (event.button !== 0 || !(event.target instanceof Element) || rail.current?.contains(event.target) || event.target.closest('.limr-selection-toolbar,.limr-overlay-positioner') || isOwnedImagePreview(event.target, rail.current)) return;
      const marker = event.target.closest<HTMLElement>('[data-limr-anchor]');
      if (marker && runtime.anchors.get(marker.dataset.limrAnchor!) === marker) return;
      deferredRecovery.current = false; runtime.activate(null); setAlignment(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      deferredRecovery.current = false;
      const active = runtime.interaction.get().active;
      if (active) { runtime.anchors.get(active)?.focus({ preventScroll: true }); runtime.activate(null); }
      setAlignment(null);
    };
    window.document.addEventListener('pointerdown', dismiss); window.document.addEventListener('keydown', escape);
    return () => { observer.disconnect(); window.document.removeEventListener('pointerdown', dismiss); window.document.removeEventListener('keydown', escape); };
  }, [runtime]);
  const { targets, focusGroup } = useMemo(() => {
    const targets = new Map<string, Target>();
    const cap = Math.min(600, geometry.viewportHeight * .72, geometry.height);
    let focusGroup: string | undefined;
    const boxes = plans.map(plan => {
    let contentHeight = 0, selectedTop = 0, selectedHeight = 0;
    const cardPositions = plan.items.map(item => {
      const height = sizes.actual.get(item.id) ?? item.height, top = contentHeight;
      if (item.id === alignment) { selectedTop = top; selectedHeight = height; }
      contentHeight += height + gap;
      return { id: item.id, top, height };
    });
    contentHeight = Math.max(0, contentHeight - gap);
    const isFocused = plan.items.some(item => item.id === alignment);
    if (isFocused) focusGroup = plan.id;
    let height = plan.folded ? Math.min(contentHeight, Math.max(plan.height, isFocused ? Math.min(cap, selectedHeight + 24) : 0)) : Math.min(contentHeight, cap);
    if (plan.folded && !isFocused) height = foldWindowHeight(cardPositions, height, gap);
    let top = plan.anchorTop, offset = 0;
    if (isFocused && alignment) {
      const anchor = (geometry.anchors.get(alignment) ?? top) + markerOffset, inset = selectedTop > 0 ? 24 : 0;
      // The tail window shrinks to real remaining content. No scroll padding
      // or empty spacer is needed to align a late card with its marker.
      height = Math.min(height, contentHeight - selectedTop + inset);
      const desiredTop = Math.max(0, plan.anchorTop + markerOffset - inset, Math.min(anchor - inset, plan.items.at(-1)!.anchorTop + markerOffset + selectedHeight - height));
      offset = Math.max(0, Math.min(contentHeight - height, selectedTop - (anchor - desiredTop)));
      top = anchor - selectedTop + offset;
    }
    const cutCard = cardPositions.find(card => card.top < height && card.top + card.height > height);
    const bottomFade = plan.folded && !isFocused && cutCard ? Math.max(24, cutCard.height * .5) : 24;
    targets.set(plan.id, { top, height, offset, contentHeight, bottomFade, cards: cardPositions });
    return { id: plan.id, anchorTop: top, height, weight: isFocused ? 10000 : 1 };
    });
    let placement = boxes;
    if (locked) {
      const activePin = interaction.active && interaction.activeSource === 'sidebar' && pinnedLock.current?.id === interaction.active ? pinnedLock.current : null;
      let pinnedWindow: Target | undefined;
      if (activePin && (!alignment || alignment === activePin.id || activePin.group !== locked.group)) {
        const activeTarget = targets.get(activePin.group), activeCard = activeTarget?.cards.find(card => card.id === activePin.id);
        if (activeTarget && activeCard) {
          activeTarget.offset = activePin.offset;
          activeTarget.height = Math.min(activeTarget.contentHeight, Math.max(activeTarget.height, Math.min(cap, activeCard.top - activeTarget.offset + activeCard.height)));
          activeTarget.offset = Math.max(activeTarget.offset, activeCard.top + activeCard.height - activeTarget.height);
          activeTarget.offset = Math.max(0, Math.min(activeTarget.contentHeight - activeTarget.height, activeTarget.offset));
          pinnedWindow = activeTarget;
        }
      }
      const target = targets.get(locked.group), selected = target?.cards.find(card => card.id === locked.id);
      if (target && selected) {
        focusGroup = interaction.active === locked.id ? locked.group : focusGroup ?? activePin?.group;
        if (target !== pinnedWindow) target.offset = Math.max(0, Math.min(target.contentHeight - target.height, locked.offset));
        target.top = locked.top - selected.top + target.offset;
        placement = reflowSidebar(boxes.map(box => ({ ...box, height: targets.get(box.id)!.height })),
          { id: locked.group, top: target.top, boxes: locked.boxes }, gap);
      }
    }
    const positions = fitSidebarBoxes(placement, gap, geometry.height, focusGroup);
    for (const [id, target] of targets) target.top = positions.get(id)!;
    return { targets, focusGroup };
  }, [plans, sizes.actual, alignment, geometry.anchors, geometry.height, geometry.viewportHeight, gap, locked, interaction.active, interaction.activeSource, markerOffset]);
  useIsomorphicLayoutEffect(() => { currentTargets.current = targets; }, [targets]);
  useSidebarMotion(rail, targets, membership, `${alignment ?? ''}:${interaction.active ?? ''}:${locked?.id ?? ''}`, geometry, gap, focusGroup,
    interaction.hoverSource === 'sidebar' ? 'locked' : !interaction.hovered || hoveringActiveMarker ? 'return' : 'align', resumePointer);
  const focusTarget = focused ? [...targets.values()].find(target => target.cards.some(card => card.id === focused)) : undefined;
  const focusCard = focusTarget?.cards.find(card => card.id === focused);
  useSidebarDocumentAlignment(runtime, true,
    focusSource === 'sidebar' && focused ? geometry.anchors.get(focused) : undefined,
    focusTarget && focusCard ? focusTarget.top + focusCard.top - focusTarget.offset : undefined, preserveDocumentOffset);
  const activate = useCallback((id: string) => {
    const lock = lockCard(id), state = runtime.interaction.get();
    pinnedLock.current = state.active === id ? null : lock ?? null;
    runtime.activate(state.active === id ? null : id, 'sidebar');
    if (cards.current.get(id)?.matches(':hover')) runtime.hover(id, 'sidebar');
  }, [runtime, lockCard]);
  const referenceText = useMemo(() => createAnnotationReferenceReader(document), [document]);
  const annotationGroups = useMemo(() => new Map(decorations.occurrences.map(item => [item.id, item.annotationIds.flatMap(id => { const annotation = decorations.annotations.get(id); return annotation ? [annotation] : []; })])), [decorations]);
  const occurrences = useMemo(() => new Map(decorations.occurrences.map(item => [item.id, item])), [decorations.occurrences]);
  const renderItem = useCallback((occurrence: AnnotationOccurrence) => {
    const id = occurrence.id, annotation = decorations.annotations.get(occurrence.annotationIds[0]);
    const definition = runtime.annotationTypes.get(annotation?.type ?? 'citation'), palette = definition?.sidebar;
    const active = interaction.active === id;
    const cardStyle = {
      [renderCard ? '--limr-sidebar-card-height' : '--limr-sidebar-layout-height']: `${Math.max(80, Math.min(560, geometry.viewportHeight * .65, geometry.height))}px`,
      '--limr-annotation-color': palette?.color ?? definition?.color, '--limr-annotation-border': palette?.borderColor,
      '--limr-annotation-title': palette?.titleColor, '--limr-annotation-text': palette?.textColor, '--limr-annotation-excerpt': palette?.excerptColor,
      '--limr-annotation-preview': palette?.previewColor, '--limr-sidebar-preview-lines': String(Math.max(1, Math.floor(palette?.previewLines ?? 2))),
    } as CSSProperties;
    return <div key={id} ref={element => { if (element) cards.current.set(id, element); else cards.current.delete(id); }} className="limr-sidebar-card"
      data-occurrence={id} data-type={annotation?.type} data-default-card={!renderCard || undefined} data-citations={annotation?.type === 'citation' || undefined} data-active={focused === id || undefined} data-expanded={active || undefined} style={cardStyle}
      onPointerEnter={event => { if (event.pointerType !== 'touch') hoverCard(id, { x: event.clientX, y: event.clientY }); }}
      onPointerMove={event => {
        if (event.pointerType !== 'touch' && deferredRecovery.current && !rail.current?.hasAttribute('data-returning')) {
          deferredRecovery.current = false; setPointerInRail(true); hoverCard(id);
        }
      }}
      onPointerLeave={() => { if (runtime.interaction.get().hovered === id && runtime.interaction.get().hoverSource === 'sidebar') runtime.hover(null); }}
      onFocus={event => { if (!event.currentTarget.contains(event.relatedTarget)) hoverCard(id); }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget) && runtime.interaction.get().hovered === id && runtime.interaction.get().hoverSource === 'sidebar') runtime.hover(null); }}
      onClick={event => { if ((!active || definition?.sidebar?.collapseOnContentClick) && !renderCard && !event.defaultPrevented && !(event.target as Element).closest('button,a,input,textarea,select,summary,[role="button"],[contenteditable],[data-limr-card-interactive]') && window.getSelection()?.isCollapsed !== false) activate(id); }}>
      {renderCard ? renderCard({ occurrence, active, activate: () => activate(id) }) : <SidebarCardBody occurrence={occurrence} annotation={annotation} annotations={annotationGroups.get(id)!}
        reference={referenceText(occurrence)} point={decorations.referenceRanges.get(id)?.start === decorations.referenceRanges.get(id)?.end} active={active}
        title={definition?.label ?? annotation?.type ?? locale.annotations} toggleLabel={active ? locale.collapse : locale.expand} Preview={palette?.Preview} activate={activate} />}
    </div>;
  }, [runtime, decorations, interaction.active, focused, geometry.viewportHeight, geometry.height, renderCard, annotationGroups, referenceText, locale.annotations, locale.collapse, locale.expand, activate, hoverCard]);
  const content = useMemo(() => plans.map(plan => <section key={plan.id} className="limr-sidebar-cluster" data-group={plan.id} data-collapsible={plan.folded || undefined}>
      <div className="limr-sidebar-cluster-list"><div className="limr-sidebar-cluster-items" style={{ gap }}>
        {plan.items.map(item => renderItem(occurrences.get(item.id)!))}
      </div></div>
    </section>), [plans, gap, renderItem, occurrences]);
  return <aside ref={rail} className={`limr-sidebar ${className}`} aria-label={locale.annotations} data-sync="document" data-collapse-overflow="true" data-limr-theme={theme} data-limr-appearance={appearance} style={style}
    onPointerEnter={event => {
      if (rail.current?.hasAttribute('data-returning')) { if (event.pointerType !== 'touch') deferredPointer.current = { x: event.clientX, y: event.clientY }; }
      else setPointerInRail(true);
    }}
    onPointerMove={event => { if (event.pointerType !== 'touch' && rail.current?.hasAttribute('data-returning')) deferredPointer.current = { x: event.clientX, y: event.clientY }; }}
    onPointerLeave={() => {
      deferredPointer.current = null; deferredRecovery.current = false; setPointerInRail(false);
      if (runtime.interaction.get().hoverSource !== 'sidebar') setCardLock(null);
    }}>
    {content}
  </aside>;
}
