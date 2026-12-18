import styled from 'styled-components';

const Wrapper = styled.div`
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;

  .messages-container {
    flex: 1;
    overflow-y: auto;
    /* Keeps the sticky headers' z-index inside the list, so they can't paint over popovers outside it. */
    isolation: isolate;
  }

  .empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    height: 100%;
    gap: 12px;

    p {
      color: ${(props) => props.theme.colors.text.muted};
      font-size: 13px;
    }
  }

  .add-message-link {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: ${(props) => props.theme.font.size.md};
    color: ${(props) => props.theme.primary.text};
    cursor: pointer;
    background: none;
    border: none;
    padding: 4px 0;

    &:hover {
      opacity: 0.8;
    }
  }
`;

export default Wrapper;
