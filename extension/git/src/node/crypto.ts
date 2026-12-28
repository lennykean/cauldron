// The part of Node's `crypto` that Git's extension needs: a name for its socket. There is no socket here, so any
// name will do. This is not a real hash, and nothing may use it as one.

class Name {
  #value = 0;

  update(text: string | Uint8Array): this {
    for (const char of String(text)) this.#value = (Math.imul(this.#value, 31) + char.charCodeAt(0)) | 0;
    return this;
  }

  digest(): string {
    return (this.#value >>> 0).toString(16).padStart(16, '0');
  }
}

export const createHash = () => new Name();
export const randomBytes = (size: number, callback: (error: null, bytes: Buffer) => void) => callback(null, Buffer.from(crypto.getRandomValues(new Uint8Array(size))));
