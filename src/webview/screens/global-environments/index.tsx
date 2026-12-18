import { createRoot } from 'react-dom/client';
import GlobalEnvironments from './GlobalEnvironments';
import '../styles/tailwind.css';

// Where a right-click opens a menu: text that can be edited, and a row with a menu of its own
const MENU_AREAS = 'input[type="text"], input[type="search"], .CodeMirror, [data-vscode-context]';

// VS Code offers Cut, Copy and Paste on a right-click anywhere in a webview, unless the click is cancelled
document.addEventListener('contextmenu', (event) => {
  const { target } = event;

  if (target instanceof Element && !target.closest(MENU_AREAS)) {
    event.preventDefault();
  }
});

const rootElement = document.getElementById('root');

if (rootElement) {
  createRoot(rootElement).render(<GlobalEnvironments />);
}
