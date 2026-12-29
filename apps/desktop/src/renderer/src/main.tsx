import React from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './style.css'
import './appearance.css'
import './library-view.css'
import './dialog-controls.css'
import './resume-banner.css'
import './window.css'

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
