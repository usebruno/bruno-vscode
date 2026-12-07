import clsx from 'clsx';
import { kebabCase } from 'lodash';
import { valueToString } from '@usebruno/common/utils';
import type { EnvironmentVariable } from '@bruno-types';

const EnvironmentVariables = ({ variables }: { variables: EnvironmentVariable[] }) => {
  return (
    <div className="overflow-y-auto rounded-lg border">
      <table className="w-full table-fixed border-collapse text-sm">
        <thead className="select-none">
          <tr>
            <th className="w-9 border-b border-r bg-sideBar-background px-2.5 py-1 align-middle font-medium" aria-label="Enabled"></th>
            <th className="w-1/3 border-b border-r bg-sideBar-background px-2.5 py-1 text-left align-middle font-medium">Name</th>
            <th className="border-b border-r bg-sideBar-background px-2.5 py-1 text-left align-middle font-medium">Value</th>
            <th className="w-20 border-b bg-sideBar-background px-2.5 py-1 align-middle font-medium">Secret</th>
          </tr>
        </thead>

        <tbody className="divide-y">
          {variables.map(({ uid, name, value, enabled, secret, dataType }) => {
            const normalizedName = kebabCase(name);

            return (
              <tr key={uid} data-testid={`env-var-row-${normalizedName}`}>
                <td className="border-r px-2.5 py-1 text-center align-middle">
                  <input
                    type="checkbox"
                    className="size-3.5 align-middle accent-focusBorder"
                    checked={enabled}
                    disabled
                    aria-label={`${name} enabled`}
                  />
                </td>

                <td className="border-r px-2.5 py-1 break-words align-middle" data-testid={`env-var-name-${normalizedName}`}>
                  {name}
                </td>

                <td className="border-r px-2.5 py-1 align-middle">
                  <div className="flex items-center gap-2">
                    <span
                      className={clsx('min-w-0 flex-1 whitespace-pre-wrap break-words font-mono', secret && 'text-security-disc')}
                      data-testid={`env-var-value-${normalizedName}`}
                    >
                      {valueToString(value, 2)}
                    </span>
                    {dataType && dataType !== 'string' && (
                      <span className="rounded-full bg-badge-background px-1.5 text-xs text-badge-foreground">{dataType}</span>
                    )}
                  </div>
                </td>

                <td className="px-2.5 py-1 text-center align-middle">
                  <input
                    type="checkbox"
                    className="size-3.5 align-middle accent-focusBorder"
                    checked={secret}
                    disabled
                    aria-label={`${name} secret`}
                    data-testid={`env-var-secret-${normalizedName}`}
                  />
                </td>
              </tr>
            )
          })}

          {variables.length <= 0 && (
            <tr>
              <td className="px-2.5 py-1 italic text-descriptionForeground" colSpan={4}>No variables</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
};

export default EnvironmentVariables;
