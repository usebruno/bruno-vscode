import styled from 'styled-components';

const Wrapper = styled.div`
  font-size: ${(props) => props.theme.font.size.sm};
  padding-bottom: 1rem;

  form {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    max-width: 400px;
  }

  .title {
    font-size: ${(props) => props.theme.font.size.base};
    font-weight: 500;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;

    > span {
      color: ${(props) => props.theme.colors.text.subtext1};
    }
  }

  input[type='text'],
  input[type='datetime-local'],
  select {
    width: 100%;
    height: 28px;
    padding: 0 0.4rem;
    border-radius: 3px;
    border: solid 1px ${(props) => props.theme.input.border};
    background-color: ${(props) => props.theme.input.bg};
    color: ${(props) => props.theme.text};
    outline: none;

    &:focus {
      border-color: ${(props) => props.theme.input.focusBorder};
    }
  }

  /* Keeps the native date picker icon visible */
  .vscode-dark & input,
  .vscode-dark & select {
    color-scheme: dark;
  }

  .muted {
    color: ${(props) => props.theme.colors.text.muted};
  }

  .error-message {
    color: ${(props) => props.theme.colors.text.danger};
  }
`;

export default Wrapper;
