import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { bootTheme } from './lib/theme';
import './index.css';

// Before the first render, not inside a component. Setting the attribute in
// an effect would paint the light theme for one frame and then swap — a white
// flash on a black UI, which is exactly the thing that makes a dark theme
// feel bolted on.
bootTheme();

const root = document.getElementById('root');
if (!root) throw new Error('#root missing from index.html');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
