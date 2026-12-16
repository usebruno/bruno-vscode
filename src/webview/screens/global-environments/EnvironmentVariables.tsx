import clsx from 'clsx';
import { IconTrash } from '@tabler/icons';
import { BRUNO_VARIABLE_DATATYPES, parseValueByDataType, validateDataTypeValue, valueToString } from '@usebruno/common/utils';
import type { BrunoVariableDataType, EnvironmentVariable, GlobalEnvironmentsScreenMessage, UID } from '@bruno-types';
import { VARIABLE_NAME_REGEX } from '@bruno-utils/regex';
import MultiLineEditor from '../editor/MultiLineEditor';
import type { Variables } from '../editor/VariableInfo';
import { postToHost } from '../ipc';

interface EnvironmentVariablesProps {
  /** The environment the table shows, which Save and Reset act on. */
  environmentUid: UID;
  /** The table's rows. The last one is blank, for the next variable. */
  variables: EnvironmentVariable[];
  /** The active environment's variables, which a value can refer to as `{{name}}`. */
  activeVariables: Variables;
  onChange: (variables: EnvironmentVariable[]) => void;
}

function getNameError(name: string): string | null {
  if (!name.trim()) {
    return 'Name cannot be empty';
  }

  if (!VARIABLE_NAME_REGEX.test(name)) {
    return 'Name contains invalid characters. Must only contain alphanumeric characters, "-", "_", "." and cannot start with a digit.';
  }

  return null;
}

const EnvironmentVariables = ({ environmentUid, variables, activeVariables, onChange }: EnvironmentVariablesProps) => {
  const updateVariable = (uid: UID, changes: Partial<EnvironmentVariable>) => {
    onChange(variables.map(
      (variable) => {
        return (
          variable.uid === uid
            ? { ...variable, ...changes }
            : variable
        );
      }
    ));
  };

  const removeVariable = (uid: UID, row: HTMLTableRowElement | null) => {
    // The pressed button goes with its row, so focus moves to the name in the row after it.
    // There is always one: the blank row is last and has no delete button.
    row?.nextElementSibling?.querySelector<HTMLInputElement>('input[type="text"]')?.focus();
    onChange(variables.filter((variable) => variable.uid !== uid));
  };

  return (
    <>
      <div className="overflow-y-auto rounded-lg border">
        <table className="w-full table-fixed border-collapse text-sm" aria-label="Variables">
          <thead className="select-none">
            <tr>
              <th scope="col" className="w-9 border-b border-r bg-sideBar-background px-2.5 py-1 align-middle font-medium" aria-label="Enabled"></th>
              <th scope="col" className="w-1/3 border-b border-r bg-sideBar-background px-2.5 py-1 text-left align-middle font-medium">Name</th>
              <th scope="col" className="border-b border-r bg-sideBar-background px-2.5 py-1 text-left align-middle font-medium">Value</th>
              <th scope="col" className="w-20 border-b border-r bg-sideBar-background px-2.5 py-1 align-middle font-medium">Secret</th>
              <th scope="col" className="w-10 border-b bg-sideBar-background px-2.5 py-1 align-middle font-medium" aria-label="Delete"></th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {variables.map(({ uid, value, enabled, secret, dataType = 'string', ...variable }, index) => {
              const name = variable.name || '';
              const isBlankRow = index === variables.length - 1 && !name.trim();
              const nameError = isBlankRow ? null : getNameError(name);
              const typeError = validateDataTypeValue(parseValueByDataType(value, dataType), dataType);

              return (
                <tr key={uid} data-testid={isBlankRow ? 'env-var-row-new' : `env-var-row-${name}`}>
                  <td className="border-r px-2.5 py-1 text-center align-middle">
                    {!isBlankRow && (
                      <input
                        type="checkbox"
                        className="size-3.5 align-middle accent-focusBorder"
                        checked={enabled}
                        onChange={(event) => updateVariable(
                          uid,
                          { enabled: event.target.checked }
                        )}
                        aria-label={`${name} enabled`}
                        data-testid={`env-var-enabled-${name}`}
                      />
                    )}
                  </td>
                  <td className="border-r px-2.5 py-1 align-middle outline-1 -outline-offset-1 outline-focusBorder focus-within:outline">
                    <input
                      type="text"
                      className="w-full bg-transparent outline-none"
                      value={name}
                      placeholder={isBlankRow ? 'Name' : undefined}
                      onChange={(event) => updateVariable(uid, { name: event.target.value })}
                      aria-label="Variable name"
                      aria-invalid={Boolean(nameError)}
                      aria-describedby={nameError ? `name-error-${uid}` : undefined}
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      data-testid={isBlankRow ? 'env-var-name-new' : `env-var-name-${name}`}
                    />
                    {nameError && (
                      <p id={`name-error-${uid}`} className="text-xs text-errorForeground" data-testid={`env-var-name-error-${name}`}>
                        {nameError}
                      </p>
                    )}
                  </td>
                  <td className="border-r px-2.5 py-1 align-middle outline-1 -outline-offset-1 outline-focusBorder focus-within:outline">
                    <div className="flex items-center gap-2">
                      <MultiLineEditor
                        label={isBlankRow ? 'New variable value' : `${name} value`}
                        value={valueToString(value, 2)}
                        placeholder={isBlankRow ? 'Value' : ''}
                        isSecret={secret}
                        variables={activeVariables}
                        onChange={(edited) => updateVariable(uid, { value: edited })}
                        testId={isBlankRow ? 'env-var-value-new' : `env-var-value-${name}`}
                      />
                      {!isBlankRow && (
                        <select
                          className="cursor-pointer rounded border border-transparent bg-dropdown-background text-xs text-dropdown-foreground hover:border-dropdown-border focus-visible:border-focusBorder focus-visible:outline-none"
                          value={dataType}
                          // "string" is what a variable is without a data type, so it is not written down
                          onChange={(event) => updateVariable(
                            uid,
                            {
                              dataType: event.target.value === 'string'
                                ? undefined
                                : event.target.value as BrunoVariableDataType
                            }
                          )}
                          aria-label={`${name} data type`}
                          aria-describedby={typeError ? `type-error-${uid}` : undefined}
                          data-testid={`datatype-selector-${name}`}
                        >
                          {BRUNO_VARIABLE_DATATYPES.map((type) => (
                            <option key={type} value={type}>{type}</option>
                          ))}
                        </select>
                      )}
                    </div>
                    {typeError && (
                      <p id={`type-error-${uid}`} className="text-xs text-editorWarning-foreground" data-testid={`env-var-type-error-${name}`}>
                        {typeError}
                      </p>
                    )}
                  </td>
                  <td className="border-r px-2.5 py-1 text-center align-middle">
                    {!isBlankRow && (
                      <input
                        type="checkbox"
                        className="size-3.5 align-middle accent-focusBorder"
                        checked={secret}
                        onChange={(event) => updateVariable(uid, { secret: event.target.checked })}
                        aria-label={`${name} secret`}
                        data-testid={`env-var-secret-${name}`}
                      />
                    )}
                  </td>
                  <td className="px-1 py-1 text-center align-middle">
                    {!isBlankRow && (
                      <button
                        type="button"
                        className="inline-flex rounded p-0.5 align-middle text-icon-foreground outline-1 outline-contrastActiveBorder hover:bg-toolbar-hoverBackground hover:outline-dashed focus-visible:outline focus-visible:outline-1 focus-visible:outline-focusBorder"
                        title="Delete"
                        aria-label={`Delete ${name}`}
                        onClick={(event) => removeVariable(uid, event.currentTarget.closest('tr'))}
                        data-testid={`env-var-delete-${name}`}
                      >
                        <IconTrash size={16} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-3 flex gap-2">
        <button
          type="button"
          className={clsx(
            'rounded border border-button-border bg-button-background px-3 py-1 text-button-foreground',
            'hover:bg-button-hoverBackground focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-focusBorder'
          )}
          onClick={() => postToHost<GlobalEnvironmentsScreenMessage>(
            { channel: 'global-environments:save', environmentUid }
          )}
          title="Save changes"
          data-testid="save-env"
        >
          Save
        </button>
        <button
          type="button"
          className={clsx(
            'rounded border border-button-border bg-button-secondaryBackground px-3 py-1 text-button-secondaryForeground',
            'hover:bg-button-secondaryHoverBackground focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-focusBorder'
          )}
          onClick={() => postToHost<GlobalEnvironmentsScreenMessage>(
            { channel: 'global-environments:reset', environmentUid }
          )}
          title="Reset changes"
          data-testid="reset-env"
        >
          Reset
        </button>
      </div>
    </>
  );
};

export default EnvironmentVariables;
