import styled from 'styled-components';

const Wrapper = styled.div`
  font-size: ${(props) => props.theme.font.size.sm};

  .search,
  .cell-input {
    height: 28px;
    padding: 0 0.5rem;
    border-radius: 3px;
    border: solid 1px ${(props) => props.theme.input.border};
    background-color: ${(props) => props.theme.input.bg};
    color: ${(props) => props.theme.text};
    outline: none;

    &:focus {
      border-color: ${(props) => props.theme.input.focusBorder};
    }
  }

  .cell-input {
    width: 100%;
    min-width: 0;
    padding: 0 0.3rem;
  }

  /* Keeps the native date picker icon visible */
  .vscode-dark & .cell-input {
    color-scheme: dark;
  }

  /* Same look as Bruno's editable tables */
  .table-container {
    overflow: clip;
    border-radius: ${(props) => props.theme.border.radius.base};
    border: solid 1px ${(props) => props.theme.border.border0};
  }

  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }

  thead {
    color: ${(props) => props.theme.table.thead.color};
    background: ${(props) => props.theme.sidebar.bg};
    user-select: none;
  }

  td {
    padding: 5px 10px;
    vertical-align: middle;
    overflow-wrap: anywhere;
    border-bottom: solid 1px ${(props) => props.theme.border.border0};
    border-right: solid 1px ${(props) => props.theme.border.border0};

    &:last-child {
      border-right: none;
    }
  }

  tbody tr:last-child td {
    border-bottom: none;
  }

  tr.editing {
    background: ${(props) => props.theme.dropdown.hoverBg};
  }

  .name-column {
    width: 22%;
  }

  .actions-column {
    width: 68px;
  }

  .clamp {
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .delete-action:hover:not(:disabled) {
    background: ${(props) => props.theme.button2.color.danger.bg};
    color: ${(props) => props.theme.button2.color.danger.text};
  }

  .muted {
    color: ${(props) => props.theme.colors.text.muted};
  }

  .error-message {
    color: ${(props) => props.theme.colors.text.danger};
  }
`;

export default Wrapper;
