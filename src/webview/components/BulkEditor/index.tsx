import { useMemo, useRef } from 'react';
import get from 'lodash/get';
import CodeEditor from 'components/CodeEditor';
import { useTheme } from 'providers/Theme';
import { useSelector } from 'react-redux';
import { parseBulkKeyValue, serializeBulkKeyValue, ParsedKeyValue } from 'utils/common/bulkKeyValueUtils';
import StyledWrapper from './StyledWrapper';

interface OriginalParam {
  uid?: string;
  name?: string;
  description?: string;
}

/**
 * Preserve hidden metadata (uid, description) across a bulk edit
 * by matching parsed params back to the original set using name + proximity.
 */
const preserveMetadata = (parsed: ParsedKeyValue[], original: OriginalParam[]) => {
  const candidatesByName = new Map<string, Array<{ index: number; param: OriginalParam; matched: boolean }>>();
  original.forEach((param, index) => {
    const name = param.name || '';
    const candidates = candidatesByName.get(name) ?? [];
    candidates.push({ index, param, matched: false });
    candidatesByName.set(name, candidates);
  });

  return parsed.map((item, index) => {
    const candidates = candidatesByName.get(item.name || '');

    if (!candidates || candidates.length === 0) {
      return { ...item, description: '' };
    }

    let best = null;
    let bestDistance = Infinity;

    for (const candidate of candidates) {
      if (candidate.matched) {
        continue;
      }
      const distance = Math.abs(candidate.index - index);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = candidate;
      }
    }

    if (best) {
      best.matched = true;

      return {
        ...item,
        uid: best.param.uid,
        description: best.param.description || ''
      };
    }

    // All candidates for this name are already consumed (e.g. added duplicates).
    return { ...item, description: '' };
  });
};

const BulkEditor = ({
  params,
  onChange,
  onToggle,
  onSave,
  onRun
}: any) => {
  const preferences = useSelector((state) => state.app.preferences);
  const { displayedTheme } = useTheme();

  // Captured on mount so fields the bulk editor does not show (like descriptions) survive the roundtrip.
  const originalParamsRef = useRef(params);

  const parsedParams = useMemo(() => serializeBulkKeyValue(params), [params]);

  const handleEdit = (value: any) => {
    const parsed = parseBulkKeyValue(value);
    onChange(preserveMetadata(parsed, originalParamsRef.current));
  };

  return (
    <div className="flex flex-col flex-1 h-full min-h-0">
      <StyledWrapper className="flex-1 min-h-0" data-testid="bulk-edit-editor">
        <CodeEditor
          mode="text/plain"
          theme={displayedTheme}
          font={get(preferences, 'font.codeFont', 'default')}
          fontSize={get(preferences, 'font.codeFontSize')}
          value={parsedParams}
          onEdit={handleEdit}
          onSave={onSave}
          onRun={onRun}
        />
      </StyledWrapper>
      <div className="flex btn-action justify-between items-center mt-3 shrink-0">
        <button className="text-link select-none ml-auto" data-testid="key-value-edit-toggle" onClick={onToggle}>
          Key/Value Edit
        </button>
      </div>
    </div>
  );
};

export default BulkEditor;
