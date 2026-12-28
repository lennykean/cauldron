declare module 'library' {
  /** Node's own JavaScript, by the names of the modules. See build.ts. */
  const library: Record<string, string>;
  export default library;
}

declare module 'cjs-module-lexer/lexer' {
  /** The lexer in JavaScript. The package only offers it to `require`. */
  export function parse(code: string): { exports: string[]; reexports: string[] };
}
