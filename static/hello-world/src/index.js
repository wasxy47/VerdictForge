import React from 'react';
import ReactDOM from 'react-dom';
import { view } from '@forge/bridge';

// The CSS reset must load before App (and its App.css), so the panel's own
// styles win where both set the same property (for example list padding).
import '@atlaskit/css-reset';
import App from './App';

// Load Atlassian design tokens for the user's Jira theme (light or dark).
// App.css reads them as CSS variables (var(--ds-...)); until they load, the
// light-theme fallbacks in App.css apply.
view.theme.enable();

ReactDOM.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
  document.getElementById('root')
);
