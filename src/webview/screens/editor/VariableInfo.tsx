import { useCallback, useState } from 'react';
import get from 'lodash/get';
import { IconCheck, IconCopy, IconEye, IconEyeOff } from '@tabler/icons';

import { interpolate, mockDataFunctions } from '@usebruno/common';
import { valueToString } from '@usebruno/common/utils';

import { VARIABLE_REFERENCE_REGEX, VARIABLE_NAME_REGEX } from '@bruno-utils/regex';

/** What `{{name}}` can refer to in a text. */
export interface Variables {
  /** By name. */
  values: Record<string, unknown>;
  /** The names whose value is masked wherever it is shown. */
  secrets: string[];
  /** Where they are defined, as the card names it. */
  scope: string;
}

/** The variable a card is about, and where in the window it is written. */
export interface ShownReference {
  name: string;
  anchor: { left: number; top: number; bottom: number };
  /** Opened from the keyboard: the card takes focus and gives it back when closed. */
  isFocused: boolean;
}

interface VariableInfoProps {
  referencedVariable: ShownReference;
  variables: Variables;
  /** Escape gives focus back to the text; focus that moved elsewhere stays there. */
  onClose: (returnFocus: boolean) => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  testId: string;
}

const GAP_PX = 6;
const EDGE_MARGIN_PX = 12;
const COPIED_DURATION_MS = 1000;

/** What the card says about `name`: where it comes from, a note in place of a value, or its value. */
const describeVariable = (name: string, { values, secrets, scope }: Variables) => {
  if (name.startsWith('$oauth2.')) {
    const value = get(values, name);

    return value === undefined
      ? { scope: 'OAuth2', warning: 'OAuth2 token not found. Make sure you have fetched the token with the correct Token ID.' }
      : { scope: 'OAuth2', note: 'read-only', value };
  }

  if (name.startsWith('$')) {
    return name.slice(1) in mockDataFunctions
      ? { scope: 'Dynamic', note: 'Generates random value on each request' }
      : { scope: 'Dynamic', warning: `Unknown dynamic variable "${name}". Check the variable name.` };
  }

  if (name.startsWith('process.env.')) {
    return { scope: 'Process Env', note: 'read-only', value: get(values, name) };
  }

  if (!VARIABLE_NAME_REGEX.test(name)) {
    return { scope, warning: 'Invalid variable name! Variables must only contain alpha-numeric characters, "-", "_", "."' };
  }

  const raw = get(values, name);

  if (raw === undefined) {
    return { scope: 'Undefined' };
  }

  const variablesReferenced = typeof raw === 'string'
    ? Array.from(raw.matchAll(VARIABLE_REFERENCE_REGEX), (match) => match[1].trim())
    : [];

  return {
    scope,
    value: typeof raw === 'string' ? interpolate(raw, values) : raw,
    isSecret: secrets.includes(name) || variablesReferenced.some((reference) => secrets.includes(reference))
  };
};

/** The card for one `{{variable}}` of a text: its scope and its value, to read or copy. */
const VariableInfo = ({ variables, referencedVariable, onClose, onMouseEnter, onMouseLeave, testId }: VariableInfoProps) => {
  const { name, anchor, isFocused } = referencedVariable;

  const [isRevealed, setIsRevealed] = useState(false);
  const [isCopied, setIsCopied] = useState(false);

  const { scope, note, warning, value, isSecret = false } = describeVariable(name, variables);
  const text = value === undefined ? '' : valueToString(value, 2);
  const isMasked = isSecret && !isRevealed;

  // Placed when it is in the page and its size is known: under the variable, or above when there is no room
  const place = useCallback((card: HTMLDivElement | null) => {
    if (!card) {
      return;
    }

    const { width, height } = card.getBoundingClientRect();
    const hasRoomBelow = anchor.bottom + GAP_PX + height <= window.innerHeight - EDGE_MARGIN_PX;
    const top = hasRoomBelow || anchor.top - GAP_PX - height < 0 ? anchor.bottom + GAP_PX : anchor.top - GAP_PX - height;
    const left = Math.max(0, Math.min(anchor.left, window.innerWidth - width - EDGE_MARGIN_PX));

    card.style.top = `${top}px`;
    card.style.left = `${left}px`;

    if (isFocused) {
      card.focus();
    }
  }, [anchor, isFocused]);

  const copyValue = async () => {
    await navigator.clipboard.writeText(text);
    setIsCopied(true);
    setTimeout(() => setIsCopied(false), COPIED_DURATION_MS);
  };

  return (
    <div
      ref={place}
      role="dialog"
      aria-label={`Variable ${name}`}
      tabIndex={-1}
      className="fixed z-50 w-80 max-w-full rounded border border-editorHoverWidget-border bg-editorHoverWidget-background p-2 text-sm text-editorHoverWidget-foreground shadow-md shadow-widget-shadow focus-visible:outline focus-visible:outline-1 focus-visible:outline-focusBorder"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          onClose(true);
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          onClose(false);
        }
      }}
      onMouseEnter={onMouseEnter}
      // While a button of the card has focus, the pointer leaving does not take the card away
      onMouseLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) {
          onMouseLeave();
        }
      }}
      data-testid={`${testId}-variable-info`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 break-all font-mono font-medium" data-testid={`${testId}-variable-info-name`}>{name}</span>
        <span className="shrink-0 rounded-full bg-badge-background px-1.5 text-xs text-badge-foreground" data-testid={`${testId}-variable-info-scope`}>{scope}</span>
      </div>

      {warning && (
        <p className="mt-1 text-xs text-editorWarning-foreground" data-testid={`${testId}-variable-info-warning`}
        >{warning}
        </p>
      )}

      {note && (
        <p className="mt-1 text-xs italic text-descriptionForeground" data-testid={`${testId}-variable-info-note`}>
          {note}
        </p>
      )}

      {value !== undefined && (
        <div className="mt-1 flex items-start gap-1">
          <pre className="max-h-40 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-all font-mono" data-testid={`${testId}-variable-info-value`}>
            {isMasked ? '•'.repeat(text.length) : text}
          </pre>
          {isSecret && (
            <button
              type="button"
              className="flex rounded p-0.5 text-icon-foreground outline-1 outline-contrastActiveBorder hover:bg-toolbar-hoverBackground hover:outline-dashed focus-visible:outline focus-visible:outline-1 focus-visible:outline-focusBorder"
              title={isMasked ? 'Show value' : 'Hide value'}
              aria-label={`Show value of ${name}`}
              aria-pressed={!isMasked}
              onClick={() => setIsRevealed(isMasked)}
              data-testid={`${testId}-variable-info-reveal`}
            >
              {isMasked
                ? <IconEyeOff size={16} strokeWidth={1.5} aria-hidden="true" />
                : <IconEye size={16} strokeWidth={1.5} aria-hidden="true" />
              }
            </button>
          )}
          <button
            type="button"
            className="flex rounded p-0.5 text-icon-foreground outline-1 outline-contrastActiveBorder hover:bg-toolbar-hoverBackground hover:outline-dashed focus-visible:outline focus-visible:outline-1 focus-visible:outline-focusBorder"
            title="Copy value"
            aria-label={isCopied ? 'Copied' : `Copy value of ${name}`}
            onClick={copyValue}
            data-testid={`${testId}-variable-info-copy`}
          >
            {isCopied ? <IconCheck size={16} strokeWidth={1.5} aria-hidden="true" /> : <IconCopy size={16} strokeWidth={1.5} aria-hidden="true" />}
          </button>
        </div>
      )}
    </div>
  );
};

export default VariableInfo;
