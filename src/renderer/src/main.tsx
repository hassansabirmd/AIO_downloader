import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App';
import { BrowserToolbar } from './BrowserToolbar';

const params = new URLSearchParams(window.location.search);
const root = createRoot(document.getElementById('root')!);
// The login browser window loads the same bundle for its address bar strip.
root.render(params.get('view') === 'browser' ? <BrowserToolbar windowId={Number(params.get('win'))} /> : <App />);
