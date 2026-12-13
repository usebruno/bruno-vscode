import React, { useMemo } from 'react';
import TimelineItem from '../Timeline/TimelineItem';
import { oauth2DebugCalls } from '../Timeline/buildEntries';

const RunnerTimeline = ({
  request = {},
  response = {},
  item,
  collection
}: any) => {
  const oauth2Calls = useMemo(
    () =>
      (item.oauth2Diagnostics || []).flatMap((data: Parameters<typeof oauth2DebugCalls>[0]) => oauth2DebugCalls(data)),
    [item.oauth2Diagnostics]
  );

  return (
    <div className="pb-4 w-full">
      <TimelineItem
        request={request}
        response={response}
        item={item}
        collection={collection}
        hideTimestamp={true}
      />

      {oauth2Calls.map((call: any, index: number) => (
        <TimelineItem
          key={index}
          request={call?.request}
          response={call?.response}
          item={item}
          collection={collection}
          isOauth2={true}
          hideTimestamp={true}
        />
      ))}
    </div>
  );
};

export default RunnerTimeline;
