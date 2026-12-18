import React, { memo, useCallback, useMemo, useRef, useState, useEffect, useLayoutEffect } from 'react';
import { TableVirtuoso, type ItemProps } from 'react-virtuoso';
import { IconTrash, IconAlertCircle, IconGripVertical, IconMinusVertical } from '@tabler/icons';
import { Tooltip } from 'react-tooltip';
import { uuid } from '@bruno-utils/uuid';
import StyledWrapper from './StyledWrapper';

interface EditableRow {
  uid: string;
  [key: string]: unknown;
}

interface RowContext {
  reorderable: boolean;
  reorderableRowCount: number;
  isLastEmptyRow: (row: EditableRow, index: number) => boolean;
  handleDragStart: (e: React.DragEvent, index: number) => void;
  handleDragOver: (e: React.DragEvent, index: number) => void;
  handleDrop: (e: React.DragEvent, index: number) => void;
  handleDragEnd: () => void;
  setHoveredRow: (index: number | null) => void;
}

const TableRow = memo(({ item, context, ...rest }: ItemProps<EditableRow> & { context: RowContext }) => {
  const rowIndex = rest['data-item-index'] ?? -1;
  const { reorderable, reorderableRowCount, isLastEmptyRow, handleDragStart, handleDragOver, handleDrop, handleDragEnd, setHoveredRow } = context;
  const canDrag = reorderable && rowIndex >= 0 && !isLastEmptyRow(item, rowIndex) && rowIndex < reorderableRowCount;

  return (
    <tr
      {...rest}
      draggable={canDrag}
      onDragStart={canDrag ? (e) => handleDragStart(e, rowIndex) : undefined}
      onDragOver={canDrag ? (e) => handleDragOver(e, rowIndex) : undefined}
      onDrop={canDrag ? (e) => handleDrop(e, rowIndex) : undefined}
      onDragEnd={canDrag ? handleDragEnd : undefined}
      onMouseEnter={() => setHoveredRow(rowIndex)}
      onMouseLeave={() => setHoveredRow(null)}
    />
  );
});

const EditableTable = ({
  columns,
  rows,
  onChange,
  defaultRow,
  getRowError,
  showCheckbox = true,
  showDelete = true,
  disableCheckbox = false,
  checkboxLabel = '',
  checkboxKey = 'enabled',
  reorderable = false,
  onReorder,
  showAddRow = true,
  testId,
  resizableColumns = true
}: any) => {
  const tableRef = useRef<HTMLDivElement>(null);
  const emptyRowUidRef = useRef<string | null>(null);
  const [hoveredRow, setHoveredRow] = useState<number | null>(null);
  const [, setDragStart] = useState(null);
  const [scrollParent, setScrollParent] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    let parent = tableRef.current?.parentElement;
    while (parent) {
      const { overflowY } = getComputedStyle(parent);
      if (overflowY === 'auto' || overflowY === 'scroll') {
        setScrollParent(parent);

        return;
      }
      parent = parent.parentElement;
    }
  }, []);

  // Column resize state
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const resizingRef = useRef<{
    columnKey: string;
    startX: number;
    startWidth: number;
  } | null>(null);

  // Initialize column widths from column definitions
  useEffect(() => {
    if (!tableRef.current) return;
    const tableWidth = tableRef.current.offsetWidth;
    const initialWidths: Record<string, number> = {};

    columns.forEach((col: any) => {
      if (col.width) {
        if (typeof col.width === 'string' && col.width.endsWith('%')) {
          initialWidths[col.key] = (parseFloat(col.width) / 100) * tableWidth;
        } else if (typeof col.width === 'number') {
          initialWidths[col.key] = col.width;
        }
      }
    });

    if (Object.keys(initialWidths).length > 0) {
      setColumnWidths(initialWidths);
    }
  }, [columns]);

  // Handle column resize
  const handleColumnResizeStart = useCallback((e: React.MouseEvent, columnKey: string) => {
    e.preventDefault();
    e.stopPropagation();

    const th = (e.target as HTMLElement).closest('td');
    if (!th) return;

    resizingRef.current = {
      columnKey,
      startX: e.clientX,
      startWidth: th.offsetWidth
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!resizingRef.current) return;

      const { columnKey, startX, startWidth } = resizingRef.current;
      const diff = e.clientX - startX;
      const newWidth = Math.max(50, startWidth + diff);

      setColumnWidths(prev => ({
        ...prev,
        [columnKey]: newWidth
      }));
    };

    const handleMouseUp = () => {
      if (resizingRef.current) {
        resizingRef.current = null;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);

    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  const createEmptyRow = useCallback(() => {
    const newUid = uuid();
    emptyRowUidRef.current = newUid;
    return {
      uid: newUid,
      [checkboxKey]: true,
      ...defaultRow
    };
  }, [defaultRow, checkboxKey]);

  const rowsWithEmpty = useMemo(() => {
    if (!showAddRow) {
      return rows;
    }

    if (rows.length === 0) {
      return [createEmptyRow()];
    }

    const lastRow = rows[rows.length - 1];
    const keyColumn = columns.find((col: any) => col.isKeyField);

    if (keyColumn) {
      const lastRowKeyValue = keyColumn.getValue ? keyColumn.getValue(lastRow) : lastRow[keyColumn.key];
      const isLastRowEmpty = !lastRowKeyValue || (typeof lastRowKeyValue === 'string' && lastRowKeyValue.trim() === '');

      if (isLastRowEmpty) {
        return rows;
      }
    }

    if (!emptyRowUidRef.current || rows.some((r: any) => r.uid === emptyRowUidRef.current)) {
      emptyRowUidRef.current = uuid();
    }

    return [...rows, {
      uid: emptyRowUidRef.current,
      [checkboxKey]: true,
      ...defaultRow
    }];
  }, [rows, columns, defaultRow, checkboxKey, createEmptyRow, showAddRow]);

  const isEmptyRow = useCallback((row: any) => {
    const keyColumn = columns.find((col: any) => col.isKeyField);
    if (!keyColumn) return false;

    const value = keyColumn.getValue ? keyColumn.getValue(row) : row[keyColumn.key];
    return !value || (typeof value === 'string' && value.trim() === '');
  }, [columns]);

  const isLastEmptyRow = useCallback((row: any, index: any) => {
    if (!showAddRow) return false;
    return index === rowsWithEmpty.length - 1 && isEmptyRow(row);
  }, [rowsWithEmpty.length, isEmptyRow, showAddRow]);

  const handleValueChange = useCallback((rowUid: any, key: any, value: any) => {
    const rowIndex = rowsWithEmpty.findIndex((r: any) => r.uid === rowUid);
    if (rowIndex === -1) return;

    const currentRow = rowsWithEmpty[rowIndex];
    const isLast = rowIndex === rowsWithEmpty.length - 1;
    const wasEmpty = isEmptyRow(currentRow);

    const keyColumn = columns.find((col: any) => col.isKeyField);
    const isKeyFieldChange = keyColumn && keyColumn.key === key;

    let updatedRows = rowsWithEmpty.map((row: any) => {
      if (row.uid === rowUid) {
        return { ...row, [key]: value };
      }
      return row;
    });

    // Only add a new empty row when the key field is filled
    if (showAddRow && isLast && wasEmpty && isKeyFieldChange && value && value.trim() !== '') {
      emptyRowUidRef.current = uuid();
      updatedRows.push({
        uid: emptyRowUidRef.current,
        [checkboxKey]: true,
        ...defaultRow
      });
    }

    const hasAnyValue = (row: any) => {
      for (const col of columns) {
        const val = col.getValue ? col.getValue(row) : row[col.key];
        const defaultVal = defaultRow[col.key];
        if (val && val !== defaultVal && (typeof val !== 'string' || val.trim() !== '')) {
          return true;
        }
      }
      return false;
    };

    const result = updatedRows.filter((row: any, i: any) => {
      if (showAddRow && i === updatedRows.length - 1) {
        return hasAnyValue(row);
      }
      return true;
    });

    onChange(result);
  }, [rowsWithEmpty, columns, onChange, checkboxKey, defaultRow, isEmptyRow, showAddRow]);

  const handleCheckboxChange = useCallback((rowUid: any, checked: any) => {
    handleValueChange(rowUid, checkboxKey, checked);
  }, [handleValueChange, checkboxKey]);

  const handleRemoveRow = useCallback((rowUid: any) => {
    const filteredRows = rows.filter((row: any) => row.uid !== rowUid);
    onChange(filteredRows);
  }, [rows, onChange]);

  const getColumnWidth = useCallback((column: any) => {
    // Use resized width if available
    if (columnWidths[column.key]) {
      return `${columnWidths[column.key]}px`;
    }
    if (column.width) return column.width;
    return 'auto';
  }, [columnWidths]);

  const handleDragStart = useCallback((e: any, index: any) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', index);
    setDragStart(index);
  }, []);

  const handleDragOver = useCallback((e: any, index: any) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setHoveredRow(index);
  }, []);

  const handleDrop = useCallback((e: any, toIndex: any) => {
    e.preventDefault();
    const fromIndex = parseInt(e.dataTransfer.getData('text/plain'), 10);
    if (fromIndex !== toIndex && onReorder) {
      const reorderableRows = showAddRow ? rowsWithEmpty.slice(0, -1) : rowsWithEmpty;
      const updatedOrder = [...reorderableRows];
      const [movedRow] = updatedOrder.splice(fromIndex, 1);
      updatedOrder.splice(toIndex, 0, movedRow);
      onReorder({ updateReorderedItem: updatedOrder.map((row) => row.uid) });
    }
    setDragStart(null);
    setHoveredRow(null);
  }, [onReorder, rowsWithEmpty, showAddRow]);

  const handleDragEnd = useCallback(() => {
    setDragStart(null);
    setHoveredRow(null);
  }, []);

  const renderCell = useCallback((column: any, row: any, rowIndex: any) => {
    const isEmpty = isLastEmptyRow(row, rowIndex);
    const value = column.getValue ? column.getValue(row) : row[column.key];
    const error = getRowError?.(row, rowIndex, column.key);

    if (column.render) {
      return column.render({
        row,
        value,
        rowIndex,
        isLastEmptyRow: isEmpty,
        onChange: (newValue: any) => handleValueChange(row.uid, column.key, newValue),
        error
      });
    }

    return (
      <div className="flex items-center">
        <input
          type="text"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck="false"
          className="mousetrap"
          value={value || ''}
          readOnly={column.readOnly}
          placeholder={isEmpty ? column.placeholder || column.name : ''}
          onChange={(e) => handleValueChange(row.uid, column.key, e.target.value)}
        />
        {error && !isEmpty && (
          <span>
            <IconAlertCircle
              data-tooltip-id={`error-${row.uid}-${column.key}`}
              className="text-red-600 cursor-pointer"
              size={20}
            />
            <Tooltip
              className="tooltip-mod"
              id={`error-${row.uid}-${column.key}`}
              html={error}
            />
          </span>
        )}
      </div>
    );
  }, [isLastEmptyRow, getRowError, handleValueChange]);

  const reorderableRowCount = showAddRow ? rowsWithEmpty.length - 1 : rowsWithEmpty.length;

  const virtuosoContext = useMemo(() => ({
    reorderable,
    reorderableRowCount,
    isLastEmptyRow,
    handleDragStart,
    handleDragOver,
    handleDrop,
    handleDragEnd,
    setHoveredRow
  }), [
    reorderable,
    reorderableRowCount,
    isLastEmptyRow,
    handleDragStart,
    handleDragOver,
    handleDrop,
    handleDragEnd
  ]);

  const renderHeaderRow = useCallback(() => (
    <tr>
      {showCheckbox && (
        <td className="text-center">{checkboxLabel}</td>
      )}
      {columns.map((column: any, colIndex: number) => (
        <td
          key={column.key}
          style={{ width: getColumnWidth(column), position: 'relative' }}
        >
          {column.name}
          {resizableColumns && colIndex < columns.length - 1 && (
            <div
              className="column-resize-handle"
              onMouseDown={(e) => handleColumnResizeStart(e, column.key)}
            />
          )}
        </td>
      ))}
      {showDelete && (
        <td style={{ width: '60px' }}></td>
      )}
    </tr>
  ), [showCheckbox, checkboxLabel, columns, getColumnWidth, resizableColumns, handleColumnResizeStart, showDelete]);

  const renderBodyRow = useCallback((rowIndex: number, row: any) => {
    const isEmpty = isLastEmptyRow(row, rowIndex);
    const canDrag = reorderable && !isEmpty && rowIndex < reorderableRowCount;

    return (
      <>
        {showCheckbox && (
          <td className="text-center relative">
            {reorderable && canDrag && (
              <div
                draggable
                className="drag-handle group absolute z-10 left-[-8px] top-1/2 -translate-y-1/2 p-1 cursor-grab"
              >
                {hoveredRow === rowIndex && (
                  <>
                    <IconGripVertical
                      size={14}
                      className="icon-grip hidden group-hover:block"
                    />
                    <IconMinusVertical
                      size={14}
                      className="icon-minus block group-hover:hidden"
                    />
                  </>
                )}
              </div>
            )}
            {!isEmpty && (
              <input
                type="checkbox"
                className="mousetrap"
                data-testid={`column-checkbox-${rowIndex}`}
                checked={row[checkboxKey] ?? true}
                disabled={disableCheckbox}
                onChange={(e) => handleCheckboxChange(row.uid, e.target.checked)}
              />
            )}
          </td>
        )}
        {columns.map((column: any) => <td key={column.key} data-testid={`column-${column.key}-${rowIndex}`}>
          {renderCell(column, row, rowIndex)}
        </td>)}
        {showDelete && (
          <td>
            {!isEmpty && (
              <button
                data-testid={`column-delete-${rowIndex}`}
                onClick={() => handleRemoveRow(row.uid)}
              >
                <IconTrash strokeWidth={1.5} size={18} />
              </button>
            )}
          </td>
        )}
      </>
    );
  }, [isLastEmptyRow, showCheckbox, reorderable, reorderableRowCount, hoveredRow, checkboxKey, disableCheckbox, handleCheckboxChange, columns, renderCell, showDelete, handleRemoveRow]);

  return (
    <StyledWrapper className={showCheckbox ? 'has-checkbox' : 'no-checkbox'}>
      <div className="table-container" ref={tableRef} data-testid={testId}>
        {scrollParent && (
          <TableVirtuoso
            data={rowsWithEmpty}
            context={virtuosoContext}
            components={{ TableRow }}
            customScrollParent={scrollParent}
            computeItemKey={(_, row: any) => row.uid}
            fixedHeaderContent={renderHeaderRow}
            itemContent={renderBodyRow}
          />
        )}
      </div>
    </StyledWrapper>
  );
};

export default EditableTable;
