"""multiprocessing: forked and spawned children, shared memory, semaphores and managers."""
import multiprocessing
import os
import sys
import time
from multiprocessing import shared_memory


def square(n):
    return n * n


def talk(connection, queue):
    queue.put(("child", connection.recv()))
    connection.send([1, 2, 3])


def add(value, array, lock):
    for _ in range(500):
        with lock:
            value.value += 1
    array[0] += 1.5


def write_shared(name):
    memory = shared_memory.SharedMemory(name=name)
    memory.buf[:5] = b"hello"
    memory.close()


def remember(dictionary, items, i):
    dictionary[i] = i * 10
    items.append(i)


def fail():
    sys.exit(4)


if __name__ == "__main__":
    for method in sys.argv[1:]:
        context = multiprocessing.get_context(method)
        print(method)
        ours, theirs = context.Pipe()
        queue = context.Queue()
        process = context.Process(target=talk, args=(theirs, queue))
        process.start()
        ours.send("a message")
        print(queue.get(), ours.recv())
        process.join()
        print(process.exitcode)

        value, array, lock = context.Value("i", 0), context.Array("d", 2), context.Lock()
        processes = [context.Process(target=add, args=(value, array, lock)) for _ in range(3)]
        for process in processes:
            process.start()
        for process in processes:
            process.join()
        print(value.value, array[0] >= 1.5)

        with context.Pool(3) as pool:
            print(pool.map(square, range(10)), pool.apply(os.getpid) != os.getpid())
            print(sorted(pool.imap_unordered(square, range(5))), pool.apply_async(square, (12,)).get())
            try:
                pool.apply(square, ("text",))
            except TypeError as error:
                print(error)

        memory = shared_memory.SharedMemory(create=True, size=4096)
        process = context.Process(target=write_shared, args=(memory.name,))
        process.start()
        process.join()
        print(bytes(memory.buf[:5]))
        memory.close()
        memory.unlink()

        with context.Manager() as manager:
            dictionary, items = manager.dict(), manager.list()
            processes = [context.Process(target=remember, args=(dictionary, items, i)) for i in range(3)]
            for process in processes:
                process.start()
            for process in processes:
                process.join()
            print(sorted(dictionary.items()), sorted(items))

        process = context.Process(target=fail)
        process.start()
        process.join()
        sleeper = context.Process(target=time.sleep, args=(1000,))
        sleeper.start()
        sleeper.terminate()
        sleeper.join()
        print(process.exitcode, sleeper.exitcode)
