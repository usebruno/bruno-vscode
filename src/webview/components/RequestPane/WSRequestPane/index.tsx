import classnames from 'classnames';
import Documentation from 'components/Documentation/index';
import RequestHeaders from 'components/RequestPane/RequestHeaders';
import StatusDot from 'components/StatusDot/index';
import ToolHint from 'components/ToolHint/index';
import ActionIcon from 'ui/ActionIcon';
import { IconPlus, IconWand } from '@tabler/icons';
import { find } from 'lodash';
import { updateRequestPaneTab } from 'providers/ReduxStore/slices/tabs';
import { updateRequestBody } from 'providers/ReduxStore/slices/collections';
import { useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import toast from 'react-hot-toast';
import HeightBoundContainer from 'ui/HeightBoundContainer';
import { getPropertyFromDraftOrRequest, getSelectedWsMessageIndex } from 'utils/collections/index';
import { prettifyJsonString } from 'utils/common/index';
import { uuid } from '@bruno-utils/uuid';
import xmlFormat from 'xml-formatter';
import WsBody from '../WsBody/index';
import type { WSBodyRef } from '../WsBody/index';
import StyledWrapper from './StyledWrapper';
import WSAuth from './WSAuth';
import WSSettingsPane from '../WSSettingsPane/index';
import { hasEffectiveAuth } from 'utils/auth';
import { AUTH_MODES_WS } from 'utils/common/constants';
import type { WebSocketMessage, WebSocketRequestBody } from '@bruno-types';

const PRETTIFIERS: Record<string, (content: string) => string> = {
  json: prettifyJsonString,
  xml: (content) => xmlFormat(content, { collapseContent: true })
};

const WSRequestPane = ({
  item,
  collection,
  handleRun
}: any) => {
  const dispatch = useDispatch();
  const tabs = useSelector((state) => state.tabs.tabs);
  const activeTabUid = useSelector((state) => state.tabs.activeTabUid);

  const body = getPropertyFromDraftOrRequest(item, 'request.body') as WebSocketRequestBody | undefined;
  // Held here, not in WsBody, so the open messages survive switching pane tabs.
  const [expandedUidList, setExpandedUidList] = useState<string[]>(() => {
    const messages = body?.ws || [];
    const uid = messages[getSelectedWsMessageIndex(messages)]?.uid;

    return uid ? [uid] : [];
  });
  const [newMessageUid, setNewMessageUid] = useState<string | null>(null);
  const wsBodyRef = useRef<WSBodyRef>(null);

  const selectTab = (tab: any) => {
    // The new message's name editor opens once; coming back to Body doesn't reopen it.
    setNewMessageUid(null);
    dispatch(updateRequestPaneTab({
      uid: item.uid,
      requestPaneTab: tab
    }));
  };

  const focusedTab = find(tabs, (t) => t.uid === activeTabUid);

  const addNewMessage = () => {
    const currentMessages: WebSocketMessage[] = Array.isArray(body?.ws)
      ? body.ws.map((msg) => ({ ...msg, selected: false }))
      : [];
    const uid = uuid();

    currentMessages.push({
      uid,
      name: `message ${currentMessages.length + 1}`,
      content: '',
      type: 'json',
      selected: true
    });

    dispatch(updateRequestBody({
      content: currentMessages,
      itemUid: item.uid,
      collectionUid: collection.uid
    }));

    setExpandedUidList((prev) => [...prev, uid]);
    setNewMessageUid(uid);
    // The scroll runs on the next animation frame, after the new message renders.
    wsBodyRef.current?.scrollMessageToTop(currentMessages.length - 1);
  };

  const onPrettifyAll = () => {
    const currentMessages = body?.ws ? [...body.ws] : [];
    let changed = false;

    currentMessages.forEach((msg, i) => {
      const prettify = msg.type && PRETTIFIERS[msg.type];

      if (!prettify) {
        return;
      }

      try {
        const pretty = prettify(msg.content ?? '');

        if (pretty !== msg.content) {
          currentMessages[i] = { ...msg, content: pretty };
          changed = true;
        }
      } catch (e) {
        // Leave messages that don't parse unchanged.
      }
    });

    if (changed) {
      dispatch(updateRequestBody({
        content: currentMessages,
        itemUid: item.uid,
        collectionUid: collection.uid
      }));
    } else {
      toast.error('Nothing to prettify');
    }
  };

  // useEffect must be called before any early returns (React rules of hooks)
  useEffect(() => {
    if (!focusedTab?.requestPaneTab) {
      selectTab('body');
    }
  }, []);

  const getTabPanel = (tab: any) => {
    switch (tab) {
      case 'body': {
        return (
          <WsBody
            ref={wsBodyRef}
            item={item}
            collection={collection}
            handleRun={handleRun}
            onAddMessage={addNewMessage}
            expandedUidList={expandedUidList}
            setExpandedUidList={setExpandedUidList}
            newMessageUid={newMessageUid}
          />
        );
      }
      case 'headers': {
        return <RequestHeaders item={item} collection={collection} />;
      }
      case 'settings': {
        return <WSSettingsPane item={item} collection={collection} />;
      }
      case 'auth': {
        return <WSAuth item={item} collection={collection} />;
      }
      case 'docs': {
        return <Documentation item={item} collection={collection} />;
      }
      default: {
        return <div className="mt-4">404 | Not found</div>;
      }
    }
  };

  if (!activeTabUid) {
    return <div>Something went wrong</div>;
  }

  if (!focusedTab || !focusedTab.uid || !focusedTab.requestPaneTab) {
    return <div className="pb-4 px-4">An error occurred!</div>;
  }

  const getTabClassname = (tabName: any) => {
    return classnames(`tab select-none ${tabName}`, {
      active: tabName === focusedTab.requestPaneTab
    });
  };

  const headers = getPropertyFromDraftOrRequest(item, 'request.headers');
  const docs = getPropertyFromDraftOrRequest(item, 'request.docs');
  const hasAuth = hasEffectiveAuth(collection, item, AUTH_MODES_WS);

  const activeHeadersLength = headers.filter((header: any) => header.enabled).length;

  return (
    <StyledWrapper className="flex flex-col h-full relative" data-testid="ws-request-pane">
      <div className="flex flex-wrap items-center tabs" role="tablist">
        <div className={getTabClassname('body')} role="tab" data-testid="ws-request-tab-body" onClick={() => selectTab('body')}>
          Message
        </div>
        <div className={getTabClassname('headers')} role="tab" data-testid="ws-request-tab-headers" onClick={() => selectTab('headers')}>
          Headers
          {activeHeadersLength > 0 && <sup className="ml-[.125rem] font-medium">{activeHeadersLength}</sup>}
        </div>
        <div className={getTabClassname('auth')} role="tab" data-testid="ws-request-tab-auth" onClick={() => selectTab('auth')}>
          Auth
          {hasAuth && <StatusDot type="default" testId="auth" />}
        </div>
        <div className={getTabClassname('settings')} role="tab" data-testid="ws-request-tab-settings" onClick={() => selectTab('settings')}>
          Settings
        </div>
        <div className={getTabClassname('docs')} role="tab" data-testid="ws-request-tab-docs" onClick={() => selectTab('docs')}>
          Docs
          {docs && docs.length > 0 && <StatusDot type="default" testId="docs" />}
        </div>
        {focusedTab.requestPaneTab === 'body' && (
          <div className="flex items-center gap-2 ml-auto">
            <ToolHint text="Prettify All" toolhintId="prettify-all-ws">
              <ActionIcon data-testid="ws-prettify-all" aria-label="Prettify All" onClick={onPrettifyAll}>
                <IconWand size={14} strokeWidth={1.5} />
              </ActionIcon>
            </ToolHint>
            <ToolHint text="Add Message" toolhintId="add-msg-ws">
              <ActionIcon data-testid="ws-add-message" aria-label="Add Message" onClick={addNewMessage}>
                <IconPlus size={15} strokeWidth={1.5} />
              </ActionIcon>
            </ToolHint>
          </div>
        )}
      </div>
      <section
        className={classnames('flex w-full flex-1 h-full mt-4')}
      >
        <HeightBoundContainer>{getTabPanel(focusedTab.requestPaneTab)}</HeightBoundContainer>
      </section>
    </StyledWrapper>
  );
};

export default WSRequestPane;
