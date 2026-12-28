// build.ts writes these modules.
declare module 'js-debug:chromehash' {
  const bytes: Uint8Array;
  export default bytes;
}

/** debugger/js/bootloader.js */
declare module 'js-debug:bootloader' {
  const script: string;
  export default script;
}
