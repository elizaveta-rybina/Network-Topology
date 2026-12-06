/// <reference types="vite/client" />

declare interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_USE_MOCK?: string;
}

declare interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  __cy?: import('cytoscape').Core;
}
