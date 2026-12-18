import { updateRequestBody } from 'providers/ReduxStore/slices/collections';
import { IconPlus } from '@tabler/icons';
import { useEffect } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useAppDispatch } from 'providers/ReduxStore/hooks';
import type { AppCollection, AppItem, WebSocketRequestBody } from '@bruno-types';
import { getPropertyFromDraftOrRequest, getSelectedWsMessageIndex } from 'utils/collections/index';
import StyledWrapper from './StyledWrapper';
import { SingleWSMessage } from './SingleWSMessage/index';
import useMessageListScroll from './useMessageListScroll';

interface WSBodyProps {
  item: AppItem;
  collection: AppCollection;
  handleRun?: () => void;
  onAddMessage: () => void;
  expandedUidList: string[];
  setExpandedUidList: Dispatch<SetStateAction<string[]>>;
  // Uid of the message Add Message just created; it mounts with its name editor open.
  newMessageUid: string | null;
}

const WSBody = ({
  item,
  collection,
  handleRun,
  onAddMessage,
  expandedUidList,
  setExpandedUidList,
  newMessageUid
}: WSBodyProps) => {
  const dispatch = useAppDispatch();
  const body = getPropertyFromDraftOrRequest(item, 'request.body') as WebSocketRequestBody | undefined;
  const messages = body?.ws || [];
  const selectedIndex = getSelectedWsMessageIndex(messages);
  const { listRef, paneHeight, scrollMessageToTop, pinListScroll, cancelScrollFrames } = useMessageListScroll(messages.length > 0);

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

  // Scroll a new message to the top once rendered; keyed on its uid so edits don't re-scroll.
  useEffect(() => {
    const index = messages.findIndex((m) => m.uid === newMessageUid);

    if (index !== -1) {
      scrollMessageToTop(index);
    }
  }, [newMessageUid]);

  const toggleMessage = (uid: string, index: number) => {
    const isExpanded = expandedUidList.includes(uid);

    setExpandedUidList((prev) => (
      isExpanded ? prev.filter((id) => id !== uid) : [...prev, uid]
    ));

    // Scroll to the top only when expanding.
    if (!isExpanded) {
      scrollMessageToTop(index);
    }
  };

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
        ref={listRef}
        className="messages-container"
        data-testid="ws-messages-container"
        onKeyDownCapture={pinListScroll}
        onWheel={cancelScrollFrames}
        onTouchMove={cancelScrollFrames}
      >
        {messages.map((message, index) => (
          <SingleWSMessage
            key={message.uid}
            message={message}
            item={item}
            collection={collection}
            index={index}
            handleRun={handleRun}
            isExpanded={expandedUidList.includes(message.uid)}
            onToggle={() => toggleMessage(message.uid, index)}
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
