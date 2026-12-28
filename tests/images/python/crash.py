"""faulthandler prints where Python was when it crashed."""
import faulthandler
import signal
import sys

faulthandler.enable()


def outer():
    signal.raise_signal(getattr(signal, sys.argv[1]))


outer()
