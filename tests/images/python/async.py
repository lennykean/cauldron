"""asyncio: tasks, programs, connections and signals in one event loop, which is an epoll."""
import asyncio
import os
import signal
import socket
import tempfile


async def later(seconds, name, log):
    await asyncio.sleep(seconds)
    log.append(name)
    return name.upper()


async def echo(reader, writer):
    while line := await reader.readline():
        writer.write(line.upper())
        await writer.drain()
    writer.close()


async def ask(port, name):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    answers = []
    for i in range(3):
        writer.write(f"{name} {i}\n".encode())
        answers.append((await reader.readline()).decode().strip())
    writer.close()
    await writer.wait_closed()
    return answers


async def main():
    log = []
    print(await asyncio.gather(later(0.3, "third", log), later(0, "first", log), later(0.15, "second", log)), log)
    try:
        await asyncio.wait_for(asyncio.sleep(1000), 0.05)
    except TimeoutError:
        print("TimeoutError")
    task = asyncio.create_task(asyncio.sleep(1000))
    await asyncio.sleep(0)
    task.cancel()
    print((await asyncio.gather(task, return_exceptions=True))[0].__class__.__name__)

    queue = asyncio.Queue(maxsize=2)

    async def produce():
        for i in range(5):
            await queue.put(i)

    async with asyncio.TaskGroup() as group:
        group.create_task(produce())
        numbers = group.create_task(collect(queue, 5))
    print(numbers.result())

    process = await asyncio.create_subprocess_exec("cat", stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
    print(await process.communicate(b"through cat"), process.returncode)
    process = await asyncio.create_subprocess_shell("echo out; echo err >&2; exit 3", stdout=-1, stderr=-1)
    print(await process.communicate(), process.returncode)

    server = await asyncio.start_server(echo, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    print(await asyncio.gather(*(ask(port, f"client {i}") for i in range(4))))
    server.close()

    path = os.path.join(tempfile.mkdtemp(), "socket")
    server = await asyncio.start_unix_server(echo, path)
    reader, writer = await asyncio.open_unix_connection(path)
    writer.write(b"over a unix socket\n")
    print(await reader.readline())
    writer.close()
    server.close()

    loop = asyncio.get_running_loop()
    arrived = asyncio.Event()
    loop.add_signal_handler(signal.SIGTERM, arrived.set)
    loop.call_later(0.05, os.kill, os.getpid(), signal.SIGTERM)
    await asyncio.wait_for(arrived.wait(), 60)
    print("got SIGTERM")
    print(await loop.run_in_executor(None, sum, range(1000)), await asyncio.to_thread(os.path.exists, "/"))
    print((await loop.getaddrinfo("127.0.0.1", 80, type=socket.SOCK_STREAM))[0][4])


async def collect(queue, count):
    return [await queue.get() for _ in range(count)]


asyncio.run(main())
