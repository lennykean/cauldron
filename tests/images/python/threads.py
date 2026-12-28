"""Threads, and everything they use to wait for each other."""
import queue
import threading
import time

counter = 0
lock = threading.Lock()


def count():
    global counter
    for _ in range(10_000):
        with lock:
            counter += 1


threads = [threading.Thread(target=count, name=f"worker-{i}") for i in range(8)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
print(counter, threads[0].name, threads[0].is_alive(), threading.active_count())

jobs, results = queue.Queue(maxsize=3), queue.Queue()


def work():
    while (job := jobs.get()) is not None:
        results.put(job * job)
        jobs.task_done()


workers = [threading.Thread(target=work) for _ in range(3)]
for worker in workers:
    worker.start()
for i in range(50):
    jobs.put(i)
jobs.join()
for _ in workers:
    jobs.put(None)
for worker in workers:
    worker.join()
print(sorted(results.queue) == [i * i for i in range(50)])

event = threading.Event()
print(event.wait(0.05))
threading.Timer(0.05, event.set).start()
print(event.wait(60))

condition, items = threading.Condition(), []


def consume():
    with condition:
        condition.wait_for(lambda: len(items) >= 3)
        print("got", items)


consumer = threading.Thread(target=consume)
consumer.start()
for i in range(3):
    with condition:
        items.append(i)
        condition.notify()
consumer.join()

barrier = threading.Barrier(4)
order = []


def meet():
    barrier.wait()
    order.append("after")


threads = [threading.Thread(target=meet) for _ in range(3)]
for thread in threads:
    thread.start()
order.append("before")
barrier.wait()
for thread in threads:
    thread.join()
print(order)

local = threading.local()
local.value = "main"
thread = threading.Thread(target=lambda: print(hasattr(local, "value")))
thread.start()
thread.join()
print(local.value)

semaphore, most, inside = threading.Semaphore(2), 0, 0


def enter():
    global most, inside
    with semaphore:
        with lock:
            inside += 1
            most = max(most, inside)
        time.sleep(0.01)
        with lock:
            inside -= 1


threads = [threading.Thread(target=enter) for _ in range(6)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
print(most <= 2)

many = [threading.Thread(target=time.sleep, args=(0.05,)) for _ in range(50)]
for thread in many:
    thread.start()
print(threading.active_count() > 1)
for thread in many:
    thread.join()

daemon = threading.Thread(target=time.sleep, args=(1000,), daemon=True)
daemon.start()
print("the program ends, although a thread still runs")
