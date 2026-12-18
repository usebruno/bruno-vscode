import { IconArrowRight, IconDeviceFloppy, IconPlugConnected, IconPlugConnectedX } from '@tabler/icons';
import classnames from 'classnames';
import SingleLineEditor from 'components/SingleLineEditor/index';
import { requestUrlChanged } from 'providers/ReduxStore/slices/collections';
import { wsConnectOnly, saveRequest } from 'providers/ReduxStore/slices/collections/actions';
import { useTheme } from 'providers/Theme';
import React, { useEffect, useState, useMemo, useRef } from 'react';
import toast from 'react-hot-toast';
import { useDispatch } from 'react-redux';
import { isMacOS } from 'utils/common/platform';
import { hasRequestChanges } from 'utils/collections';
import { closeWsConnection, getWsConnectionStatus } from 'utils/network/index';
import StyledWrapper from './StyledWrapper';
import { interpolateUrl } from 'utils/url';
import { getAllVariables } from 'utils/collections';
import useDebounce from 'hooks/useDebounce';
import get from 'lodash/get';
import type { WebSocketConnectionStatus } from '@bruno-types';

const CONNECTION_STATUS = {
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  DISCONNECTING: 'disconnecting',
  DISCONNECTED: 'disconnected'
} as const satisfies Record<string, WebSocketConnectionStatus>;

const UNINTERACTIVE_STATES: WebSocketConnectionStatus[] = [CONNECTION_STATUS.CONNECTING, CONNECTION_STATUS.DISCONNECTING];

const useWsConnectionStatus = (requestId: string): [WebSocketConnectionStatus, React.Dispatch<React.SetStateAction<WebSocketConnectionStatus>>] => {
  const [connectionStatus, setConnectionStatus] = useState<WebSocketConnectionStatus>(CONNECTION_STATUS.DISCONNECTED);
  useEffect(() => {
    const checkConnectionStatus = async () => {
      const result = await getWsConnectionStatus(requestId) as { status?: WebSocketConnectionStatus } | null;
      setConnectionStatus(result?.status ?? CONNECTION_STATUS.DISCONNECTED);
    };
    checkConnectionStatus();
    const interval = setInterval(checkConnectionStatus, 2000);
    return () => clearInterval(interval);
  }, [requestId]);
  return [connectionStatus, setConnectionStatus];
};

const WsQueryUrl = ({
  item,
  collection,
  handleRun
}: any) => {
  const dispatch = useDispatch();
  const { theme, displayedTheme } = useTheme();
  // TODO: reaper, better state for connecting
  const saveShortcut = isMacOS() ? '⌘S' : 'Ctrl+S';
  const hasChanges = useMemo(() => hasRequestChanges(item), [item]);

  const [connectionStatus, setConnectionStatus] = useWsConnectionStatus(item.uid);
  const url = item.draft ? get(item, 'draft.request.url', '') : get(item, 'request.url', '');

  const allVariables = useMemo(() => {
    return getAllVariables(collection, item);
  }, [collection, item]);

  const interpolatedURL = useMemo(() => {
    if (!url) return '';
    return interpolateUrl({ url, variables: allVariables }) || '';
  }, [url, allVariables]);

  // Debounce interpolated URL to avoid excessive reconnections
  const debouncedInterpolatedURL = useDebounce(interpolatedURL, 400);
  const previousDeboundedInterpolatedURL = useRef(debouncedInterpolatedURL);

  const isUninteractive = UNINTERACTIVE_STATES.includes(connectionStatus);

  const handleConnect = async () => {
    setConnectionStatus(CONNECTION_STATUS.CONNECTING);
    dispatch(wsConnectOnly(item, collection.uid));
    // The URL this attempt connects to; the debounced value can still be the one before an edit.
    previousDeboundedInterpolatedURL.current = interpolatedURL;
  };

  const handleDisconnect = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setConnectionStatus(CONNECTION_STATUS.DISCONNECTING);

    try {
      const result = await closeWsConnection(item.uid) as { success?: boolean; error?: string } | null;

      if (!result?.success) {
        throw new Error(result?.error || 'Failed to close WebSocket connection');
      }

      toast.success('WebSocket connection closed');
      setConnectionStatus(CONNECTION_STATUS.DISCONNECTED);
    } catch (err) {
      console.error('Failed to close WebSocket connection:', err);
      toast.error('Failed to close WebSocket connection');
      const statusResult = await getWsConnectionStatus(item.uid) as { status?: WebSocketConnectionStatus } | null;
      setConnectionStatus(statusResult?.status ?? CONNECTION_STATUS.DISCONNECTED);
    }
  };

  const handleRunClick = async (e?: React.MouseEvent) => {
    e?.stopPropagation();

    if (isUninteractive) {
      return;
    }

    if (!url) {
      toast.error('Please enter a valid WebSocket URL');
      return;
    }

    // Send opens a connection when there is none, so it records the URL as Connect does.
    if (connectionStatus === CONNECTION_STATUS.DISCONNECTED) {
      previousDeboundedInterpolatedURL.current = interpolatedURL;
    }

    handleRun(e);
  };

  const onSave = () => {
    dispatch(saveRequest(item.uid, collection.uid));
  };

  const handleUrlChange = (value: any) => {
    const finalUrl = value?.trim() ?? value;
    dispatch(requestUrlChanged({
      itemUid: item.uid,
      collectionUid: collection.uid,
      url: finalUrl
    }));
  };

  // Detect interpolated URL changes and attempt a disconnect
  useEffect(() => {
    // With no connection there is nothing to close: follow the URL, so a connection a message's
    // Send opens is not taken for one to the old URL.
    if (connectionStatus === CONNECTION_STATUS.DISCONNECTED) {
      previousDeboundedInterpolatedURL.current = debouncedInterpolatedURL;

      return;
    }

    if (
      connectionStatus !== CONNECTION_STATUS.CONNECTED
      || previousDeboundedInterpolatedURL.current === debouncedInterpolatedURL
      || !debouncedInterpolatedURL
    ) {
      return;
    }

    setConnectionStatus(CONNECTION_STATUS.DISCONNECTING);
    // The close consumes this URL change, so a socket Send later opens at the new URL stays open.
    previousDeboundedInterpolatedURL.current = debouncedInterpolatedURL;
    closeWsConnection(item.uid).catch((err: Error) => {
      console.error('Failed to close WebSocket connection:', err);
    });
  }, [debouncedInterpolatedURL, connectionStatus, item]);

  return (
    <StyledWrapper>
      <div className="flex items-center h-full">
        <div className="flex items-center input-container flex-1 w-full min-w-0 pr-2 h-full relative" data-testid="ws-request-url">
          <div className="flex items-center justify-center px-[10px]">
            <span className="text-xs font-medium method-ws">WS</span>
          </div>
          <SingleLineEditor
            value={url}
            onSave={onSave}
            onChange={handleUrlChange}
            placeholder="ws://localhost:8080 or wss://example.com"
            className="w-full"
            theme={displayedTheme}
            onRun={handleRunClick}
            collection={collection}
            item={item}
          />
          <div className="flex items-center h-full mr-2 cursor-pointer">
            <div
              className="infotip mr-3"
              data-testid="save-request"
              onClick={(e) => {
                e.stopPropagation();
                if (!hasChanges) return;
                onSave();
              }}
            >
              <IconDeviceFloppy
                color={hasChanges ? theme.draftColor : theme.requestTabs.icon.color}
                strokeWidth={1.5}
                size={20}
                className={`${hasChanges ? 'cursor-pointer' : 'cursor-default'}`}
              />
              <span className="infotip-text text-xs">
                Save <span className="shortcut">({saveShortcut})</span>
              </span>
            </div>

            {(connectionStatus === CONNECTION_STATUS.CONNECTED || connectionStatus === CONNECTION_STATUS.DISCONNECTING) && (
              <div className="connection-controls relative flex items-center h-full gap-3 mr-3">
                <div
                  className="infotip"
                  data-testid="ws-disconnect-button"
                  onClick={(e) => {
                    if (connectionStatus === CONNECTION_STATUS.CONNECTED) {
                      handleDisconnect(e);
                    }
                  }}
                >
                  <IconPlugConnectedX
                    color={theme.colors.text.danger}
                    strokeWidth={1.5}
                    size={20}
                    className={classnames('cursor-pointer', {
                      'animate-blink': connectionStatus === CONNECTION_STATUS.DISCONNECTING
                    })}
                  />
                  <span className="infotip-text text-xs">
                    {connectionStatus === CONNECTION_STATUS.DISCONNECTING ? 'Disconnecting...' : 'Close Connection'}
                  </span>
                </div>
              </div>
            )}

            {(connectionStatus === CONNECTION_STATUS.CONNECTING || connectionStatus === CONNECTION_STATUS.DISCONNECTED) && (
              <div className="connection-controls relative flex items-center h-full gap-3 mr-3">
                <div className="infotip" onClick={handleConnect} data-testid="ws-connect-button">
                  <IconPlugConnected
                    className={classnames('cursor-pointer', {
                      'animate-pulse': connectionStatus === CONNECTION_STATUS.CONNECTING
                    })}
                    color={theme.colors.text.green}
                    strokeWidth={1.5}
                    size={20}
                  />
                  <span className="infotip-text text-xs">Connect</span>
                </div>
              </div>
            )}

            <div
              data-testid="run-button"
              className={isUninteractive ? 'cursor-default opacity-50' : 'cursor-pointer'}
              aria-disabled={isUninteractive}
              onClick={handleRunClick}
            >
              <IconArrowRight color={theme.requestTabPanel.url.icon} strokeWidth={1.5} size={20} />
            </div>
          </div>
        </div>
      </div>

      {connectionStatus === CONNECTION_STATUS.CONNECTED && <div className="connection-status-strip"></div>}
      {connectionStatus === CONNECTION_STATUS.DISCONNECTING && <div className="connection-status-strip disconnecting"></div>}
    </StyledWrapper>
  );
};

export default WsQueryUrl;
