import { useEffect, useRef, useState } from 'react';

// Frames to re-align an opened message while its editor grows.
const ALIGN_FRAMES = 12;
// Frames to hold the list's scroll after a keystroke.
const PIN_FRAMES = 8;

/**
 * Scroll and size handling for the WebSocket message list: brings a message's header to the top of
 * the list, holds the list still while typing, and tracks the list's height so an expanded editor
 * can be capped to fit inside it.
 */
const useMessageListScroll = (hasMessages: boolean) => {
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const [paneHeight, setPaneHeight] = useState(0);

  // The list only renders with messages, so re-observe it once the first is added.
  useEffect(() => {
    const list = listRef.current;

    if (!list || typeof ResizeObserver === 'undefined') {
      return;
    }

    const resizeObserver = new ResizeObserver(() => setPaneHeight(list.clientHeight));
    resizeObserver.observe(list);
    setPaneHeight(list.clientHeight);

    return () => resizeObserver.disconnect();
  }, [hasMessages]);

  const cancelScrollFrames = () => {
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }
  };

  // Runs `step` for `frames` animation frames, cancelling any earlier run.
  const runOnScrollFrames = (frames: number, step: (list: HTMLDivElement) => void) => {
    cancelScrollFrames();
    let remaining = frames;

    const tick = () => {
      const list = listRef.current;

      if (!list) {
        scrollFrameRef.current = null;

        return;
      }

      step(list);
      remaining -= 1;
      scrollFrameRef.current = remaining > 0 ? requestAnimationFrame(tick) : null;
    };

    scrollFrameRef.current = requestAnimationFrame(tick);
  };

  // Scroll the list so the header of the message at `index` sits at the top.
  const scrollMessageToTop = (index: number) => {
    runOnScrollFrames(ALIGN_FRAMES, (list) => {
      const wrapper = list.children[index];

      if (wrapper) {
        list.scrollTop += wrapper.getBoundingClientRect().top - list.getBoundingClientRect().top;
      }
    });
  };

  // Typing can make the browser scroll the list to the cursor; hold it still for a few frames.
  // Wheel or touch scrolling releases it.
  const pinListScroll = () => {
    const list = listRef.current;

    if (!list) {
      return;
    }

    const top = list.scrollTop;

    runOnScrollFrames(PIN_FRAMES, (current) => {
      if (current.scrollTop !== top) {
        current.scrollTop = top;
      }
    });
  };

  // Cancel pending frames on unmount (safe with the first render's copy: it only reads a ref).
  useEffect(() => {
    return () => cancelScrollFrames();
  }, []);

  return { listRef, paneHeight, scrollMessageToTop, pinListScroll, cancelScrollFrames };
};

export default useMessageListScroll;
