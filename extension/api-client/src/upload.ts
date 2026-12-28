import { ApiError, type Api } from './api.ts';

/**
 * Sends bytes with a request. A message can only have JSON as its body, so the bytes go through a
 * connection that goes both ways. The answer comes after the end of the input. It is always sent
 * with status 200, because the status has to be there before the input. So an error is in the text.
 */
export async function upload<T>(api: Api, path: string, query: Record<string, string | boolean>, data: Uint8Array | ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<T> {
  const { body, input } = await api.send('POST', path, { query, upgrade: true, signal });
  if (!input) throw new Error('The connection does not go both ways');
  const source = data instanceof Uint8Array ? new Blob([data as Uint8Array<ArrayBuffer>]).stream() : data;
  // The other side can stop reading because it has already sent an explanation.
  const sending = source.pipeTo(input, { signal }).catch((error: unknown) => ({ error }));
  // Response.text() in Chrome replaces a stream error, including a local read failure, with “Failed to fetch”.
  const decoder = new TextDecoder();
  let text = '';
  for await (const piece of body) text += decoder.decode(piece, { stream: true });
  text += decoder.decode();

  const failure = await sending;
  let answer;
  try {
    answer = JSON.parse(text || 'null');
  } catch (error) {
    if (failure) throw failure.error;
    throw error;
  }
  if (answer && typeof answer.error === 'string') throw new ApiError(500, answer.error);
  if (failure) throw failure.error;
  return answer;
}
