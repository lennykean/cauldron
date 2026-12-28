/** The scripts of porter.ts and starter.ts, see build.ts. */
declare module 'porter' {
  const script: string;
  export default script;
}
declare module 'starter' {
  const script: string;
  export default script;
}
/** Everything in here, as the build puts a function around it. */
declare const runCauldronNode: () => void;
