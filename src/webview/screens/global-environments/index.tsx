import { createRoot } from 'react-dom/client';
import type { GlobalEnvironmentsHostMessage, GlobalEnvironmentsScreenMessage } from '@bruno-types';
import { onHostMessage, postToHost } from '../ipc';
import GlobalEnvironments from './GlobalEnvironments';
import '../tailwind.css';

const root = createRoot(document.getElementById('root'));

// The host sends the whole state on every change, so each message is a fresh render
onHostMessage<GlobalEnvironmentsHostMessage>(({ state }) => {
  root.render(<GlobalEnvironments state={state} />);
});

postToHost<GlobalEnvironmentsScreenMessage>({ channel: 'global-environments:ready' });
