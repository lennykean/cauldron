"""Time zones from the image's files, clocks, and what the system says about itself."""
import datetime
import locale
import os
import platform
import pwd
import socket
import sys
import time
import zoneinfo

moment = datetime.datetime(2024, 7, 1, 12, tzinfo=datetime.timezone.utc)
for name in ("America/New_York", "Asia/Kolkata", "Australia/Lord_Howe"):
    print(moment.astimezone(zoneinfo.ZoneInfo(name)).strftime("%F %T %Z %z"))
print(len(zoneinfo.available_timezones()) > 400)
os.environ["TZ"] = "Europe/Berlin"
time.tzset()
print(time.strftime("%F %T %Z", time.localtime(0)), time.timezone, time.daylight)

start, cpu = time.perf_counter(), time.process_time()
time.sleep(0.1)
print(0.1 <= time.perf_counter() - start, time.process_time() - cpu < 10, time.time() > 1.7e9)
print(time.clock_getres(time.CLOCK_MONOTONIC) <= 0.01, abs(time.time_ns() / 1e9 - time.time()) < 5)

print(platform.system(), platform.machine(), platform.python_implementation(), sys.byteorder, sys.maxsize)
print(socket.gethostname(), os.uname().nodename, pwd.getpwuid(0).pw_dir, os.path.expanduser("~"))
print(os.cpu_count() >= 1, len(os.sched_getaffinity(0)) >= 1, os.sysconf("SC_PAGE_SIZE"), sys.getfilesystemencoding())
print(locale.setlocale(locale.LC_ALL, ""), os.getloadavg()[0] >= 0, os.get_terminal_size.__name__)
