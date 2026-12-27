"""Run one prompt in an owned POSIX PTY; communicate via a JSON argument/result."""
import errno
import json
import os
import pty
import select
import signal
import subprocess
import sys
import termios
import time
import tty


def run(spec):
    master, slave = pty.openpty()
    child = None
    stdout_reader = stdout_writer = None
    try:
        os.set_blocking(master, False)
        before = termios.tcgetattr(slave)
        break_stdout = spec.get("breakStdout")
        if break_stdout:
            stdout_reader, stdout_writer = os.pipe()
            if break_stdout == "before-start":
                os.close(stdout_reader)
                stdout_reader = None
        child = subprocess.Popen(
            spec["command"], stdin=slave,
            stdout=slave if stdout_writer is None else stdout_writer, stderr=subprocess.PIPE,
            start_new_session=True,
        )
        if stdout_writer is not None:
            os.close(stdout_writer)
            stdout_writer = None
        stdout = bytearray()
        stderr = bytearray()
        readers = {child.stderr.fileno(): stderr}
        if not break_stdout:
            readers[master] = stdout
        elif stdout_reader is not None:
            readers[stdout_reader] = stdout
        chunks = spec["input"]
        if isinstance(chunks, str):
            chunks = [chunks]
        chunks = iter(chunks)
        payload = b""
        send_at = None
        input_started = False
        parent_input_bytes = 0
        terminal_restored = None
        deadline = time.monotonic() + 10
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Prompt or CLI completion timed out")
            now = time.monotonic()
            if send_at is None and spec["prompt"].encode() in stdout:
                send_at = now
            if send_at is not None and now >= send_at and not payload:
                if stdout_reader is not None and (break_stdout == "after-prompt" or input_started):
                    readers.pop(stdout_reader, None)
                    os.close(stdout_reader)
                    stdout_reader = None
                chunk = next(chunks, None)
                input_started = True
                if chunk is not None:
                    payload = chunk.encode()
                else:
                    send_at = float("inf")

            if child.poll() is not None and terminal_restored is None:
                restored = termios.tcgetattr(slave)
                # macOS can set PENDIN when raw mode is restored before any input arrives.
                pending_input = getattr(termios, "PENDIN", 0)
                restored[3] &= ~pending_input
                before[3] &= ~pending_input
                terminal_restored = restored == before
                # Read as the parent on the same terminal, including partial lines.
                tty.setraw(slave, termios.TCSANOW)
                readers[slave] = None

            waiting = 0.1 if send_at is None or payload else min(0.1, max(0, send_at - now))
            ready, writable, _ = select.select(list(readers), [master] if payload else [], [], waiting)
            if writable:
                try:
                    payload = payload[os.write(master, payload):]
                except BlockingIOError:
                    pass
                if not payload:
                    send_at = time.monotonic() + 0.012
            for fd in ready:
                try:
                    chunk = os.read(fd, 65536)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    chunk = b""
                if fd == slave:
                    parent_input_bytes += len(chunk)
                elif chunk:
                    readers[fd].extend(chunk)
                else:
                    del readers[fd]
            if terminal_restored is not None and not ready and send_at in (None, float("inf")):
                break
        if send_at is None and break_stdout != "before-start":
            raise RuntimeError("CLI exited without displaying the expected prompt")
        code = child.wait(timeout=1)
        return {
            "stdout": stdout.decode(errors="replace"),
            "stderr": stderr.decode(errors="replace"),
            "exitCode": code if code >= 0 else 128 - code,
            "terminalRestored": terminal_restored,
            "parentInputBytes": parent_input_bytes,
        }
    finally:
        if child is not None:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGKILL)
            child.wait(timeout=2)
            child.stderr.close()
        if stdout_reader is not None:
            os.close(stdout_reader)
        if stdout_writer is not None:
            os.close(stdout_writer)
        os.close(master)
        os.close(slave)


print(json.dumps(run(json.loads(sys.argv[1]))))
