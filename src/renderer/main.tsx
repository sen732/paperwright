import { createRoot } from 'react-dom/client';
import { setDefaultEditRunner } from '../engine/edit';
import { createBrowserEditRunner } from './workers/worker-edit-runner';
import { App } from './components/App';
import { ErrorBoundary } from './components/ErrorBoundary';

// Editing runs in a worker so a large document never freezes the interface.
setDefaultEditRunner(createBrowserEditRunner());

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root element');
createRoot(rootElement).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
