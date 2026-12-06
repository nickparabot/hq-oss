"""Runs INSIDE the stand-in hermes container (dind harness). Prints one JSON line.

stdin: {"tcp": [[host, port], ...], "http": [url, ...]}
"""
import json
import socket
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

targets = json.loads(sys.stdin.readline())


def tcp(hp):
    h, p = hp
    s = socket.socket()
    s.settimeout(3)
    try:
        s.connect((h, p))
        return f"{h}:{p}", "OPEN"
    except socket.timeout:
        return f"{h}:{p}", "timeout"
    except OSError as e:
        return f"{h}:{p}", type(e).__name__
    finally:
        s.close()


def http(u):
    try:
        return u, str(urllib.request.urlopen(urllib.request.Request(u), timeout=6).status)
    except urllib.error.HTTPError as e:
        return u, str(e.code)
    except Exception as e:  # noqa: BLE001
        return u, "000:" + type(e).__name__


with ThreadPoolExecutor(48) as ex:
    res = {"tcp": dict(ex.map(tcp, targets["tcp"])), "http": dict(ex.map(http, targets["http"]))}
try:
    res["dns"] = socket.gethostbyname("example.com")
except OSError as e:
    res["dns"] = "FAIL:" + type(e).__name__
gw = [ln.split() for ln in open("/proc/net/route").read().splitlines()[1:]]
res["default_route"] = [
    (r[0], socket.inet_ntoa(int(r[2], 16).to_bytes(4, "little"))) for r in gw if r[1] == "00000000"]
print(json.dumps(res))
