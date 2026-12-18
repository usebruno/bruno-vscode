import { IconTrash, IconSend, IconChevronRight, IconChevronDown } from '@tabler/icons';
import CodeEditor from 'components/CodeEditor/index';
import ToolHint from 'components/ToolHint/index';
import { get } from 'lodash';
import type { RootState } from 'providers/ReduxStore';
import { useAppDispatch } from 'providers/ReduxStore/hooks';
import { updateRequestBody } from 'providers/ReduxStore/slices/collections';
import { sendRequest } from 'providers/ReduxStore/slices/collections/actions';
import { useTheme } from 'providers/Theme';
import React, { useState } from 'react';
import { useSelector } from 'react-redux';
import toast from 'react-hot-toast';
import type { AppCollection, AppItem, WebSocketMessage, WebSocketRequestBody } from '@bruno-types';
import { getPropertyFromDraftOrRequest } from 'utils/collections/index';
import WSRequestBodyMode from '../BodyMode/index';
import StyledWrapper from './StyledWrapper';

interface SingleWSMessageProps {
  message: WebSocketMessage;
  item: AppItem;
  collection: AppCollection;
  index: number;
  handleRun?: (() => void) | undefined;
  isExpanded: boolean;
  onToggle: () => void;
  isNew: boolean;
  isSelected: boolean;
  onSelect: () => void;
  paneHeight: number;
}

const codemirrorMode: Record<string, string> = {
  text: 'application/text',
  xml: 'application/xml',
  json: 'application/ld+json'
};

// Maps a stored type or picked mode to json, xml or text.
const typeToMode = (type?: string | null) => {
  switch (type) {
    case 'json': return 'json';
    case 'xml': return 'xml';
    default: return 'text';
  }
};

// Space the message header takes above an expanded editor, in px.
const HEADER_ALLOWANCE = 44;
// Minimum height of the expanded editor's cap, in px.
const MIN_EDITOR_HEIGHT = 160;
// Cap as a share of the window before the pane has been measured.
const UNMEASURED_PANE_SHARE = 0.6;
// Extra room added below the content's lines, in px.
const EDITOR_PADDING = 10;

export const SingleWSMessage = ({
  message,
  item,
  collection,
  index,
  handleRun,
  isExpanded,
  onToggle,
  isNew,
  isSelected,
  onSelect,
  paneHeight
}: SingleWSMessageProps) => {
  const dispatch = useAppDispatch();
  const { displayedTheme } = useTheme();
  const preferences = useSelector((state: RootState) => state.app.preferences);
  // Only rendered for WebSocket requests.
  const body = getPropertyFromDraftOrRequest(item, 'request.body') as WebSocketRequestBody;

  const { name, content, type } = message;
  const displayMode = typeToMode(type);
  const displayName = name || `message ${index + 1}`;

  // A message the user just added mounts with its name editor open.
  const [isEditing, setIsEditing] = useState(isNew);
  const [editValue, setEditValue] = useState(displayName);
  const labelTooltipId = `ws-msg-label-${message.uid ?? index}`;

  const saveName = (value: string) => {
    const trimmed = value.trim();
    const newName = trimmed || `message ${index + 1}`;

    setIsEditing(false);

    if (newName === displayName) {
      return;
    }

    const currentMessages = Array.isArray(body.ws) ? [...body.ws] : [];

    currentMessages[index] = {
      ...currentMessages[index],
      name: newName
    };

    dispatch(updateRequestBody({
      content: currentMessages,
      itemUid: item.uid,
      collectionUid: collection.uid
    }));
  };

  const handleNameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'Enter':
        saveName(editValue);
        break;
      case 'Escape':
        setEditValue(displayName);
        setIsEditing(false);
        break;
      case 's':
        // fallthrough
      case 'S':
        if (e.metaKey || e.ctrlKey) {
          // Commit the name; VS Code's save keybinding saves the request.
          saveName(editValue);
        }
        break;
    }
  };

  const handleHeaderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) {
      return;
    }

    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onToggle();
    }
  };

  const handleNameBlur = () => {
    saveName(editValue);
  };

  const handleNameClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setEditValue(displayName);
    setIsEditing(true);
  };

  const fontSize = get(preferences, 'font.codeFontSize', 14);
  const lineHeight = fontSize * 1.5;

  const maxEditorHeight = paneHeight
    ? Math.max(MIN_EDITOR_HEIGHT, paneHeight - HEADER_ALLOWANCE)
    : Math.round(window.innerHeight * UNMEASURED_PANE_SHARE);
  const lineCount = (content || '').split('\n').length;
  const contentHeight = (lineCount + 1) * lineHeight + EDITOR_PADDING;
  const editorHeight = `${Math.min(contentHeight, maxEditorHeight)}px`;

  const onUpdateMessageType = (newMode: string) => {
    const currentMessages = [...(body.ws || [])];

    currentMessages[index] = {
      ...currentMessages[index],
      type: typeToMode(newMode)
    };

    dispatch(updateRequestBody({
      content: currentMessages,
      itemUid: item.uid,
      collectionUid: collection.uid
    }));
  };

  const onEdit = (value: string) => {
    const currentMessages = [...(body.ws || [])];

    currentMessages[index] = {
      ...currentMessages[index],
      name: displayName,
      content: value
    };

    dispatch(updateRequestBody({
      content: currentMessages,
      itemUid: item.uid,
      collectionUid: collection.uid
    }));
  };

  const onDeleteMessage = () => {
    const currentMessages = [...(body.ws || [])];

    currentMessages.splice(index, 1);

    dispatch(updateRequestBody({
      content: currentMessages,
      itemUid: item.uid,
      collectionUid: collection.uid
    }));
  };

  // Goes through sendRequest, like the URL bar's Send, so it connects when needed and the message
  // gets the same variables (global environment and prompt variables included).
  const onSendMessage = () => {
    dispatch(sendRequest(item, collection.uid, index)).catch((err: Error) => {
      toast.error(err.message || 'Failed to send message');
    });
  };

  return (
    <StyledWrapper
      className={!isSelected ? 'disabled' : ''}
      data-testid={`ws-message-${index}`}
      onMouseUpCapture={(e: React.MouseEvent<HTMLDivElement>) => {
        if (isSelected || (e.target as HTMLElement).closest('.hover-action-btn.delete')) {
          return;
        }

        onSelect();
      }}
    >
      <div
        className="accordion-header"
        data-testid={`ws-message-header-${index}`}
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={handleHeaderKeyDown}
      >
        <div className="accordion-left">
          {isExpanded ? (
            <IconChevronDown size={14} strokeWidth={2} />
          ) : (
            <IconChevronRight size={14} strokeWidth={2} />
          )}
          {isEditing ? (
            <input
              ref={(node) => node?.focus()}
              className="name-input"
              data-testid={`ws-message-name-input-${index}`}
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onKeyDown={handleNameKeyDown}
              onBlur={handleNameBlur}
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <ToolHint
              text={displayName}
              toolhintId={labelTooltipId}
              className="message-label-anchor"
              place="bottom-start"
              positionStrategy="fixed"
              tooltipStyle={{ maxWidth: '320px', whiteSpace: 'normal', wordBreak: 'break-word' }}
            >
              <span
                className="message-label"
                data-testid={`ws-message-label-${index}`}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={handleNameClick}
              >
                {displayName}
              </span>
            </ToolHint>
          )}
        </div>
        <div className="accordion-actions" onClick={(e) => e.stopPropagation()}>
          <div className="hover-actions">
            <ToolHint text="Send" toolhintId={`send-msg-${index}`} place="bottom">
              <button onClick={onSendMessage} className="hover-action-btn" data-testid={`ws-send-msg-${index}`}>
                <IconSend size={14} strokeWidth={1.5} />
              </button>
            </ToolHint>
            {(body.ws || []).length > 1 && (
              <ToolHint text="Delete" toolhintId={`delete-msg-${index}`} place="bottom">
                <button onClick={onDeleteMessage} className="hover-action-btn delete" data-testid={`ws-delete-msg-${index}`}>
                  <IconTrash size={14} strokeWidth={1.5} />
                </button>
              </ToolHint>
            )}
          </div>
          <WSRequestBodyMode mode={displayMode} onModeChange={onUpdateMessageType} messageId={index} />
        </div>
      </div>
      {isExpanded && (
        <div
          className="accordion-body"
          data-testid={`ws-message-body-${index}`}
          style={{ height: editorHeight }}
        >
          <CodeEditor
            collection={collection}
            item={item}
            theme={displayedTheme}
            font={get(preferences, 'font.codeFont', 'default')}
            fontSize={fontSize}
            value={content ?? ''}
            onEdit={onEdit}
            onRun={handleRun}
            mode={codemirrorMode[displayMode]}
            enableVariableHighlighting={true}
          />
        </div>
      )}
    </StyledWrapper>
  );
};
