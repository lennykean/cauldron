// bundle.ts writes this module.
declare module 'node-api:workers' {
  export const workers: Record<string, (require: (name: string) => unknown) => void>;
  export const requireModule: (name: string) => unknown;
}
