#!/usr/bin/env python3
"""
Minimal TCP-to-stdio binary frame multiplexer for --network none container tests.
Listens on 127.0.0.1:80 (HTTP / Scry) and 127.0.0.1:443 (direct HTTPS detector)
and forwards raw byte streams over stdin/stdout using 9-byte binary frames:
  [type: u8][connId: u32 BE][length: u32 BE][payload]
Never logs request or response contents.
"""

import asyncio
import json
import os
import struct
import sys
import threading

FRAME_OPEN = 1
FRAME_DATA = 2
FRAME_FIN = 3
FRAME_RESET = 4

write_lock = threading.Lock()


def write_frame(ftype: int, conn_id: int, payload: bytes = b"") -> None:
    header = struct.pack(">BII", ftype, conn_id, len(payload))
    buf = header + payload
    with write_lock:
        view = memoryview(buf)
        total = 0
        while total < len(buf):
            written = os.write(1, view[total:])
            if written <= 0:
                raise BrokenPipeError("stdout closed")
            total += written


class MuxServer:
    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop
        self.next_id = 1
        self.writers: dict[int, asyncio.StreamWriter] = {}
        self.stop_event = asyncio.Event()

    async def handle_client(
        self, port: int, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        conn_id = self.next_id
        self.next_id += 1
        self.writers[conn_id] = writer
        meta = json.dumps({"port": port}).encode("utf-8")
        try:
            write_frame(FRAME_OPEN, conn_id, meta)
            while True:
                data = await reader.read(65536)
                if not data:
                    write_frame(FRAME_FIN, conn_id)
                    break
                write_frame(FRAME_DATA, conn_id, data)
        except Exception:
            try:
                write_frame(FRAME_RESET, conn_id)
            except Exception:
                pass
        finally:
            self.writers.pop(conn_id, None)
            try:
                writer.close()
            except Exception:
                pass

    def on_frame(self, ftype: int, conn_id: int, payload: bytes) -> None:
        writer = self.writers.get(conn_id)
        if writer is None:
            return
        if ftype == FRAME_DATA:
            try:
                writer.write(payload)
            except Exception:
                self._close_writer(conn_id)
        elif ftype == FRAME_FIN:
            try:
                if writer.can_write_eof():
                    writer.write_eof()
                else:
                    writer.close()
            except Exception:
                pass
            self.writers.pop(conn_id, None)
            try:
                writer.close()
            except Exception:
                pass
        elif ftype == FRAME_RESET:
            self._close_writer(conn_id)

    def _close_writer(self, conn_id: int) -> None:
        writer = self.writers.pop(conn_id, None)
        if writer is not None:
            try:
                writer.close()
            except Exception:
                pass

    def stdin_reader(self) -> None:
        buf = bytearray()
        try:
            while True:
                chunk = os.read(0, 65536)
                if not chunk:
                    break
                buf.extend(chunk)
                offset = 0
                while len(buf) - offset >= 9:
                    ftype, conn_id, length = struct.unpack_from(">BII", buf, offset)
                    if len(buf) - offset < 9 + length:
                        break
                    payload = bytes(buf[offset + 9 : offset + 9 + length])
                    offset += 9 + length
                    self.loop.call_soon_threadsafe(self.on_frame, ftype, conn_id, payload)
                if offset > 0:
                    del buf[:offset]
        except Exception:
            pass
        finally:
            self.loop.call_soon_threadsafe(self.stop_event.set)


async def main() -> None:
    loop = asyncio.get_running_loop()
    mux = MuxServer(loop)

    s80 = await asyncio.start_server(
        lambda r, w: mux.handle_client(80, r, w), "127.0.0.1", 80
    )
    s443 = await asyncio.start_server(
        lambda r, w: mux.handle_client(443, r, w), "127.0.0.1", 443
    )

    t = threading.Thread(target=mux.stdin_reader, daemon=True)
    t.start()

    sys.stderr.write("SCRY_MUX_READY\n")
    sys.stderr.flush()

    await mux.stop_event.wait()
    s80.close()
    s443.close()
    await s80.wait_closed()
    await s443.wait_closed()


if __name__ == "__main__":
    asyncio.run(main())
