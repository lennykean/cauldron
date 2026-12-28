"""concurrent.futures with threads and with processes."""
import concurrent.futures as futures
import math
import time


def is_prime(n):
    return n > 1 and all(n % i for i in range(2, math.isqrt(n) + 1))


def fail(_):
    raise ValueError("this one fails")


if __name__ == "__main__":
    for Executor in (futures.ThreadPoolExecutor, futures.ProcessPoolExecutor):
        with Executor(max_workers=3) as executor:
            print(Executor.__name__, [n for n, prime in zip(range(100, 160), executor.map(is_prime, range(100, 160))) if prime])
            jobs = [executor.submit(pow, 2, i) for i in range(5)]
            print(sorted(job.result() for job in futures.as_completed(jobs)))
            print(repr(executor.submit(fail, 0).exception()))
            slow = executor.submit(time.sleep, 0.3)
            try:
                slow.result(timeout=0.01)
            except TimeoutError:
                print("not done yet")
        print(slow.done())
