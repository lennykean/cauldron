// The messages of debug adapters on a stream: each has a header with its length.

export function encodeDap(message: object): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(message));
  const head = new TextEncoder().encode(`Content-Length: ${body.length}\r\n\r\n`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  return all;
}

/** Returns a function for the bytes that arrive. */
export function decodeDap<T>(onMessage: (message: T) => void): (data: Uint8Array) => void {
  let waiting: Uint8Array = new Uint8Array();
  return (data) => {
    if (waiting.length === 0) waiting = data;
    else {
      const all = new Uint8Array(waiting.length + data.length);
      all.set(waiting);
      all.set(data, waiting.length);
      waiting = all;
    }
    for (;;) {
      const head = /^Content-Length: (\d+)\r\n\r\n/i.exec(new TextDecoder('latin1').decode(waiting.subarray(0, 64)));
      if (!head) return;
      const start = head[0].length;
      const end = start + Number(head[1]);
      if (waiting.length < end) return;
      const text = new TextDecoder().decode(waiting.subarray(start, end));
      waiting = waiting.subarray(end);
      onMessage(JSON.parse(text) as T);
    }
  };
}
