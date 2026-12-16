import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import CodeMirror from 'codemirror';
import 'codemirror/addon/display/placeholder';
import 'codemirror/addon/hint/show-hint';
import 'codemirror/addon/mode/overlay';
import { IconEye, IconEyeOff } from '@tabler/icons';
import { setupAutoComplete } from '../../utils/codemirror/autocomplete';
import { defineCodeMirrorBrunoVariablesMode } from '../../utils/common/codemirror';
import { VARIABLE_REFERENCE_REGEX } from '@bruno-utils/regex';
import VariableInfo from './VariableInfo';
import type { ShownReference, Variables } from './VariableInfo';
import '../styles/codemirror.css';

interface MultiLineEditorProps {
  /** What a screen reader calls the editor. */
  label: string;
  value: string;
  placeholder?: string;
  /** Masked until its eye button is pressed. */
  isSecret?: boolean | undefined;
  /** What `{{name}}` can refer to. */
  variables: Variables;
  onChange: (value: string) => void;
  testId: string;
}

const EVERY_CHARACTER = /[\s\S]/;
const HOVER_DELAY_MS = 50;
const HIDE_DELAY_MS = 500;

const createMaskedCharacter = (): HTMLElement => {
  const bullet = document.createElement('span');

  bullet.className = 'cm-masked';
  bullet.textContent = '•';

  return bullet;
};

let modeVariables: Variables | null = null;

// The mode is one definition for every editor, so it is defined once for each set of variables
const defineVariablesMode = (variables: Variables) => {
  if (modeVariables !== variables) {
    modeVariables = variables;
    defineCodeMirrorBrunoVariablesMode(variables.values, 'text/plain', false, true);
  }
};

interface EditorSetup {
  value: string;
  placeholder: string;
  label: string;
  // Read each time: the editor outlives the render that created it
  isMaskedRef: MutableRefObject<boolean>;
  variablesRef: MutableRefObject<Variables>;
  onChangeRef: MutableRefObject<(value: string) => void>;
  /** A variable was asked for: by key when `isFocused`, by the pointer resting on it otherwise. */
  onShowVariable: (reference: ShownReference) => void;
  onHideVariable: () => void;
  onPointerLeave: () => void;
}

/** Builds the CodeMirror editor in `element`. `removeEditor` takes it out again. */
const createEditor = (element: HTMLDivElement, setup: EditorSetup) => {
  const { value, placeholder, label, isMaskedRef, variablesRef, onChangeRef, onShowVariable, onHideVariable, onPointerLeave } = setup;

  // The keyboard's way to the card a pointer gets by resting on a variable
  const showVariableAtCursor = () => {
    const { line, ch } = editor.getCursor();
    // The match the caret is in. For `http://{{host}}/api` with the caret in `host`:
    // ['{{host}}', 'host', index: 7], index is where `{{` starts
    const referencedVariable = Array.from(editor.getLine(line).matchAll(VARIABLE_REFERENCE_REGEX))
      .find(({ 0: text, index }) => {
        return index <= ch && ch <= index + text.length;
      });

    if (
      !isMaskedRef.current
      && referencedVariable
      && /variable-(valid|invalid)/.test(
        editor.getTokenTypeAt({ line, ch: referencedVariable.index + 1 })
      )
    ) {
      onShowVariable({
        name: referencedVariable[1].trim(),
        anchor: editor.charCoords({ line, ch: referencedVariable.index }, 'window'),
        isFocused: true
      });
    }
  };

  defineVariablesMode(variablesRef.current);

  const editor = CodeMirror(element, {
    value,
    placeholder,
    mode: 'brunovariables',
    theme: 'vscode',
    // A screen reader can read the text of an editable element, not of CodeMirror's hidden textarea
    inputStyle: 'contenteditable',
    screenReaderLabel: label,
    // A masked text is drawn as a bullet per character so that a screen reader does not read the text out
    specialChars: isMaskedRef.current ? EVERY_CHARACTER : CodeMirror.defaults.specialChars,
    specialCharPlaceholder: (character) => {
      return (isMaskedRef.current
        ? createMaskedCharacter()
        : CodeMirror.defaults.specialCharPlaceholder(character));
    },
    lineWrapping: true,
    // Every line is rendered, so the editor is as tall as its text
    viewportMargin: Infinity,
    // Tab moves on to the next field instead of indenting
    extraKeys: {
      'Tab': false,
      'Shift-Tab': false,
      'Cmd-I': showVariableAtCursor,
      'Ctrl-I': showVariableAtCursor
    }
  });

  editor.on('change', (_editor, { origin }) => {
    onHideVariable();

    // only report changes the user made
    if (origin !== 'setValue') {
      onChangeRef.current(editor.getValue());
    }
  });

  setupAutoComplete(
    editor,
    {
      showHintsFor: ['variables'],
      getAllVariables: () => variablesRef.current.values
    }
  );

  // CodeMirror gives its editable element a label but no role
  editor.getInputField().setAttribute('role', 'textbox');
  editor.getInputField().setAttribute('aria-multiline', 'true');

  // Aborting it removes the listeners on the element
  const listeners = new AbortController();
  const { signal } = listeners;

  // VS Code answers Undo in a webview with the browser's undo, which also undoes other fields.
  // The editor has its own history and its own key for the variable card, so those keys stop here.
  element.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && ['z', 'y', 'i'].includes(event.key.toLowerCase())) {
      event.stopPropagation();
    }
  }, { signal });

  // A masked text shows no variables, so it has no card either
  element.addEventListener('mouseover', ({ target }) => {
    const variableContainer = (target as Element).closest('.cm-variable-valid, .cm-variable-invalid');

    if (variableContainer && !isMaskedRef.current) {
      onShowVariable({
        // The name is the text between `{{` and `}}`, trimmed of spaces
        name: variableContainer.textContent.slice(2, -2).trim(),
        anchor: variableContainer.getBoundingClientRect(),
        isFocused: false
      });
    }
  }, { signal });

  element.addEventListener('mouseout', onPointerLeave, { signal });

  const removeEditor = () => {
    listeners.abort();
    element.replaceChildren();
  };

  return { editor, removeEditor };
};

/** A text editor that grows with its lines and knows `{{variables}}`. */
const MultiLineEditor = ({ label, value, placeholder = '', isSecret = false, variables, onChange, testId }: MultiLineEditorProps) => {
  const [isRevealed, setIsRevealed] = useState(false);
  const [wasSecret, setWasSecret] = useState(isSecret);
  const [referencedVariable, setReferencedVariable] = useState<ShownReference | null>(null);

  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const editorRef = useRef<CodeMirror.Editor | null>(null);
  const onChangeRef = useRef(onChange);
  const variablesRef = useRef(variables);

  // A value made secret again starts masked
  if (wasSecret !== isSecret) {
    setWasSecret(isSecret);
    setIsRevealed(false);
  }

  const isMasked = isSecret && !isRevealed;
  const isMaskedRef = useRef(isMasked);
  const editorLabel = isMasked ? `${label}, masked` : label;

  // One timer: the card is about to show, or about to go
  const schedule = (run: () => void, delay: number) => {
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(run, delay);
  };

  // The key shows the card at once, the pointer after it has rested
  const showVariable = (reference: ShownReference) => {
    if (reference.isFocused) {
      clearTimeout(timerRef.current);
      setReferencedVariable(reference);
    } else {
      schedule(() => setReferencedVariable(reference), HOVER_DELAY_MS);
    }
  };

  // The pointer leaving closes only the card the pointer opened
  const closeHoveredVariable = () => {
    schedule(
      () => setReferencedVariable((shown) => (shown && shown.isFocused ? shown : null)),
      HIDE_DELAY_MS
    );
  };

  const closeVariable = (returnFocus: boolean) => {
    clearTimeout(timerRef.current);
    setReferencedVariable(null);

    if (returnFocus) {
      editorRef.current?.focus();
    }
  };

  // Created once, so what CodeMirror calls goes through a ref
  const mountEditor = useCallback((element: HTMLDivElement) => {
    const { editor, removeEditor } = createEditor(element, {
      value,
      placeholder,
      label: editorLabel,
      isMaskedRef,
      variablesRef,
      onChangeRef,
      onShowVariable: showVariable,
      onHideVariable: () => closeVariable(false),
      onPointerLeave: closeHoveredVariable
    });

    editorRef.current = editor;

    return () => {
      clearTimeout(timerRef.current);
      editorRef.current = null;
      removeEditor();
    };
  }, []);

  // CodeMirror does not render from props: each effect applies one that changed
  useEffect(() => {
    onChangeRef.current = onChange;
  });

  useEffect(() => {
    // After typing, the prop comes back as what the editor already holds: setting it would move the caret
    if (editorRef.current && editorRef.current.getValue() !== value) {
      editorRef.current.setValue(value);
    }
  }, [value]);

  useEffect(() => {
    editorRef.current?.setOption('screenReaderLabel', editorLabel);
  }, [editorLabel]);

  useEffect(() => {
    editorRef.current?.setOption('placeholder', placeholder);
  }, [placeholder]);

  // New variables: the mode is defined again, and setting it again highlights the text again
  useEffect(() => {
    if (variablesRef.current !== variables) {
      variablesRef.current = variables;
      defineVariablesMode(variables);
      editorRef.current?.setOption('mode', 'brunovariables');
    }
  }, [variables]);

  // Setting the option draws the lines again
  useEffect(() => {
    isMaskedRef.current = isMasked;
    editorRef.current?.setOption(
      'specialChars',
      isMasked ? EVERY_CHARACTER : CodeMirror.defaults.specialChars
    );
  }, [isMasked]);

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <div ref={mountEditor} className="min-w-0 flex-1" data-testid={testId} />
      {referencedVariable && (
        <VariableInfo
          key={`${referencedVariable.name}-${referencedVariable.anchor.left}-${referencedVariable.anchor.top}`}
          referencedVariable={referencedVariable}
          variables={variables}
          onClose={closeVariable}
          onMouseEnter={() => clearTimeout(timerRef.current)}
          onMouseLeave={closeHoveredVariable}
          testId={testId}
        />
      )}

      {isSecret && (
        <button
          type="button"
          className="flex rounded p-0.5 text-icon-foreground outline-1 outline-contrastActiveBorder hover:bg-toolbar-hoverBackground hover:outline-dashed focus-visible:outline focus-visible:outline-1 focus-visible:outline-focusBorder"
          title={isMasked ? 'Show value' : 'Hide value'}
          aria-label={`Show ${label}`}
          aria-pressed={!isMasked}
          onClick={() => setIsRevealed(isMasked)}
          data-testid={`${testId}-reveal`}
        >
          {isMasked
            ? <IconEyeOff size={16} strokeWidth={1.5} aria-hidden="true" />
            : <IconEye size={16} strokeWidth={1.5} aria-hidden="true" />
          }
        </button>
      )}
    </div>
  );
};

export default MultiLineEditor;
