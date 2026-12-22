import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App';
import { MODE } from './api';
import { LocalApp } from './local/LocalApp';
import { ToastHost } from './ui';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ToastHost>
      {MODE === 'preview' ? <App /> : <LocalApp />}
    </ToastHost>
  </React.StrictMode>,
);
