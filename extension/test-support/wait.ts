export const PATIENCE = 60_000;

export async function eventually<T>(what: string, check: () => Promise<T | undefined | false> | T | undefined | false, timeout = PATIENCE): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > end) throw new Error(`Timed out while waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
