import { updateRequestBody } from 'providers/ReduxStore/slices/collections';
import { IconPlus } from '@tabler/icons';
import { useState, useRef, useEffect } from 'react';
import { useDispatch } from 'react-redux';
import type { AppCollection, AppItem, WebSocketRequestBody } from '@bruno-types';
import { getPropertyFromDraftOrRequest, getSelectedWsMessageIndex } from 'utils/collections/index';
import StyledWrapper from './StyledWrapper';
import { SingleWSMessage } from './SingleWSMessage/index';

interface WSBodyProps {
  item: AppItem;
  collection: AppCollection;
  handleRun?: () => void;
  onAddMessage: () => void;
  // Uid of the message Add Message last created.
  addedMessageUid: string | null;
}

// Frames to re-align an opened message while its editor grows.
const ALIGN_FRAMES = 12;
// Frames to hold the list's scroll after a keystroke.
const PIN_FRAMES = 8;

const WSBody = ({
  item,
  collection,
  handleRun,
  onAddMessage,
  addedMessageUid
}: WSBodyProps) => {
  const dispatch = useDispatch();
  const messagesContainerRef = useRef<HTMLDivElement | null><HTMLDivElement>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const body = getPropertyFromDraftOrRequest(item, 'request.body') as WebSocketRequestBody | undefined;
  const messages = body?.ws || [];

  const selectedIndex = getSelectedWsMessageIndex(messages);

  const [expandedUidList, setExpandedUidList] = useState<string[]>(() => {
    const uid = messages[selectedIndex]?.uid;

    return uid ? [uid] : [];
  });
  // Open the message Add Message just created, during render so it mounts open. The uid present
  // at mount is not new, so a remount (switching tabs) doesn't reopen it.
  const [seenAddedUid, setSeenAddedUid] = useState(addedMessageUid);
  const [newMessageUid, setNewMessageUid] = useState<string | null>(null);
  if (addedMessageUid !== seenAddedUid) {
    setSeenAddedUid(addedMessageUid);
    if (addedMessageUid) {
      setExpandedUidList((prev) => [...prev, addedMessageUid]);
      setNewMessageUid(addedMessageUid);
    }
  }

  // The list only renders with messages, so re-observe it once the first is added.
  const hasMessages = messages.length > 0;
  const [paneHeight, setPaneHeight] = useState(0);
  useEffect(() => {
    const messagesContainer = messagesContainerRef.current;
    if (!messagesContainer || typeof ResizeObserver === 'undefined') {
      return;
    }
    const resizeObserver = new ResizeObserver(() => setPaneHeight(messagesContainer.clientHeight));
    resizeObserver.observe(messagesContainer);
    setPaneHeight(messagesContainer.clientHeight);

    return () => resizeObserver.disconnect();
  }, [hasMessages]);

  const selectMessage = (index: number) => {
    if (index === selectedIndex) {
      return;
    }
    const updated = messages.map((msg, i) => ({
      ...msg,
      selected: i === index
    }));
    
    dispatch(updateRequestBody({
      content: updated,
      itemUid: item.uid,
      collectionUid: collection.uid
    }));
  };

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
      const list = messagesContainerRef.current;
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

  // Scroll the list so the given message's header sits at the top.
  const scrollMessageToTop = (uid: string) => {
    const index = messages.findIndex((m) => m.uid === uid);
    if (index === -1) {
      return;
    }
    runOnScrollFrames(ALIGN_FRAMES, (list) => {
      const wrapper = list.children[index];
      if (wrapper) {
        list.scrollTop += wrapper.getBoundingClientRect().top - list.getBoundingClientRect().top;
      }
    });
  };

  // Scroll a new message to the top once rendered; keyed on its uid so edits don't re-scroll.
  useEffect(() => {
    if (newMessageUid) {
      scrollMessageToTop(newMessageUid);
    }
  }, [newMessageUid]);

  const toggleMessage = (uid: string | undefined) => {
    if (!uid) {
      return;
    }
    const isExpanded = expandedUidList.includes(uid);

    setExpandedUidList((prev) => (
      isExpanded ? prev.filter((id) => id !== uid) : [...prev, uid]
    ));

    // Scroll to the top only when expanding.
    if (!isExpanded) {
      scrollMessageToTop(uid);
    }
  };

  // Typing can make the browser scroll the list to the cursor; hold it still for a few frames.
  // Wheel or touch scrolling releases it.
  const pinListScroll = () => {
    const container = messagesContainerRef.current;
    if (!container) {
      return;
    }
    const top = container.scrollTop;
    runOnScrollFrames(PIN_FRAMES, (list) => {
      if (list.scrollTop !== top) {
        list.scrollTop = top;
      }
    });
  };

  // Cancel pending frames on unmount (safe with the first render's copy: it only reads a ref).
  useEffect(() => {
    return () => cancelScrollFrames();
  }, []);

  if (!messages.length) {
    return (
      <StyledWrapper>
        <div className="empty-state">
          <p>No WebSocket messages available</p>
          <button className="add-message-link" data-testid="ws-add-message-empty" onClick={onAddMessage}>
            <IconPlus size={14} strokeWidth={1.5} />
            <span>Add message</span>
          </button>
        </div>
      </StyledWrapper>
    );
  }

  return (
    <StyledWrapper>
      <div
        ref={messagesContainerRef}
        className="messages-container"
        data-testid="ws-messages-container"
        onKeyDownCapture={pinListScroll}
        onWheel={cancelScrollFrames}
        onTouchMove={cancelScrollFrames}
      >
        {messages.map((message, index) => (
          <SingleWSMessage
            key={message.uid ?? index}
            message={message}
            item={item}
            collection={collection}
            index={index}
            handleRun={handleRun}
            isExpanded={expandedUidList.includes(message.uid)}
            onToggle={() => toggleMessage(message.uid)}
            isNew={newMessageUid === message.uid}
            isSelected={selectedIndex === index}
            onSelect={() => selectMessage(index)}
            paneHeight={paneHeight}
          />
        ))}
      </div>
    </StyledWrapper>
  );
};

export default WSBody;
