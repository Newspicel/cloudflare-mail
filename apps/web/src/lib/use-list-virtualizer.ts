import { useVirtualizer, type VirtualItem, type Virtualizer } from "@tanstack/react-virtual";
import { type RefObject, useEffect, useLayoutEffect } from "react";

interface Infinite {
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
}

interface Options {
  infinite?: Infinite;
  // Persist row measurements + scroll position under this key. Opening a thread
  // swaps the list-only route for the detail route, and since each renders its
  // own list instance React unmounts one and mounts the other. A fresh
  // virtualizer has no measurements, so every row falls back to estimateSize and
  // the list visibly jumps as ResizeObserver re-measures it. Seeding the new
  // instance from the last snapshot keeps heights (and scroll) stable.
  cacheKey?: string;
}

interface Snapshot {
  measurements: VirtualItem[];
  offset: number;
}

const snapshots = new Map<string, Snapshot>();

// One windowed list set-up shared by the mailbox and folder thread lists: rows
// self-measure (variable height from label chips / density), and when the tail
// of the rendered window nears the end it pulls the next page.
export function useListVirtualizer(
  scrollRef: RefObject<HTMLElement | null>,
  count: number,
  { infinite, cacheKey }: Options = {},
): Virtualizer<HTMLElement, Element> {
  // react-doctor-disable-next-line no-event-handler -- the cached scroll snapshot feeds the virtualizer/paging effects from render state (getVirtualItems), not from a DOM event
  const snap = cacheKey ? snapshots.get(cacheKey) : undefined;

  /* eslint-disable react-doctor/no-event-handler -- the virtualizer snapshot onChange and the paging effect derive from scroll/render state (getVirtualItems), not from a DOM event */
  // oxlint-disable-next-line react/incompatible-library -- TanStack Virtual is mutable by design; React Compiler skips this hook and callers read it fresh each render
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 64,
    overscan: 10,
    initialMeasurementsCache: snap?.measurements,
    initialOffset: snap?.offset,
    onChange: cacheKey
      ? (v) =>
          snapshots.set(cacheKey, {
            measurements: v.measurementsCache,
            offset: v.scrollOffset ?? 0,
          })
      : undefined,
  });

  // initialOffset only feeds the windowing math; the scroll element itself
  // mounts at 0, so restore its real scrollTop once seeded measurements have
  // given the spacer its correct height.
  /* eslint-disable react-hooks/exhaustive-deps, react-doctor/exhaustive-deps -- restore once on mount */
  // biome-ignore lint/correctness/useExhaustiveDependencies: restore once on mount
  useLayoutEffect(() => {
    if (snap && scrollRef.current) scrollRef.current.scrollTop = snap.offset;
  }, []);
  /* eslint-enable react-hooks/exhaustive-deps, react-doctor/exhaustive-deps */

  const items = virtualizer.getVirtualItems();
  const lastIndex = items.length ? items[items.length - 1]!.index : -1;

  useEffect(() => {
    if (infinite?.hasMore && !infinite.loadingMore && lastIndex >= count - 8) {
      infinite.loadMore();
    }
  }, [infinite, lastIndex, count]);
  /* eslint-enable react-doctor/no-event-handler */

  return virtualizer;
}

// Index range of the currently-rendered window, snapped out to `block`-sized
// boundaries. Used to fetch row labels for only what's on screen (bounding the
// request size) while keeping the query key stable as you scroll within a block.
// Takes this render's `getVirtualItems()`, not the virtualizer: the instance never
// changes, so React Compiler would memoize the block on it and freeze it.
export function visibleBlock(items: VirtualItem[], total: number, block = 25): [number, number] {
  if (items.length === 0) return [0, 0];
  const first = items[0]!.index;
  const last = items[items.length - 1]!.index;
  return [
    Math.floor(first / block) * block,
    Math.min(total, (Math.floor(last / block) + 1) * block),
  ];
}
