/** The content of the file as base64, see build.ts. */
declare module '*.wasm' {
  const code: string;
  export default code;
}
