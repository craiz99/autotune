/// <reference types="vite/client" />
import React from 'react'
import ReactDOM from 'react-dom/client'
import './styles/global.css'
import { App } from './App'

const rootEl = document.getElementById('root')
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
}

// Register offline Service Worker strictly in standalone Web builds (never inside Electron inton://app)
if (
  import.meta.env.PROD &&
  typeof window !== 'undefined' &&
  !window.intonApi &&
  'serviceWorker' in navigator &&
  window.isSecureContext
) {
  window.addEventListener('load', () => {
    const swUrl = new URL('./sw.js', document.baseURI)
    void navigator.serviceWorker.register(swUrl).catch(() => undefined)
  })
}
