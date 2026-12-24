#!/usr/bin/env python3
"""A small client of the console for scripts/e2e-install.sh.

console.py wait                 until page and gateway answer, at most a minute
console.py check <version>      sign in, read a host and watch for a change
console.py poll <log> <step>    ask for pages and data until the file <step>
                                says "stop"; count the answers of each step

The test has no TLS edge: this client sends the public host and origin itself
and keeps the session cookie, which a browser would send over https only.
"""
import collections
import http.client
import json
import os
import re
import subprocess
import sys
import threading
import time

ADDRESS = ("127.0.0.1", 28480)
HOST = "forge.example.test"
KIND = {"group": "infrastructure.cluster.x-k8s.io", "kind": "PhysicalHost"}
NAMESPACE = "forge-e2e-hosts"


def call(method, path, headers=None, body=None):
    """One request on a connection of its own: status, headers, body."""
    c = http.client.HTTPConnection(*ADDRESS, timeout=15)
    try:
        c.request(method, path, body, {"Host": HOST, "Origin": f"https://{HOST}", **(headers or {})})
        r = c.getresponse()
        return r.status, r.headers, r.read()
    finally:
        c.close()


def sign_in():
    password = json.load(open(os.environ["FORGE_E2E_DIR"] + "/credentials.json"))["lena"]
    status, headers, _ = call(
        "POST", "/auth/local/login", {"Content-Type": "application/json", "X-Forge-Login": "1"},
        json.dumps({"username": "lena", "password": password}))
    assert status in (200, 204), f"sign-in answered {status}"
    cookies = [c.split(";")[0] for c in headers.get_all("Set-Cookie") or []]
    session = {"Cookie": "; ".join(c for c in cookies if c.startswith("__Host-"))}
    info = json.loads(call("GET", "/auth/session", session)[2])
    if not info["authenticated"]:
        return None  # another gateway answered: sessions are in their memory
    assert info["username"] == "forge:lena", info
    return {**session, "X-Forge-CSRF": info["csrfToken"]}


def rpc(session, name, message):
    status, _, body = call("POST", f"/forge.v1alpha1.{name}",
                           {**session, "Content-Type": "application/json"}, json.dumps(message))
    return status, json.loads(body)


def assets():
    """The page and every file it names, from whichever pods answer."""
    status, _, page = call("GET", "/")
    assert status == 200, f"/ answered {status}"
    files = set(re.findall(r'(?:src|href)="([^"/][^"]*\.(?:js|css|svg))"', page.decode()))
    assert any(f.startswith("main-") for f in files), files
    return files


def check(version):
    for f in assets():
        assert call("GET", "/" + f)[0] == 200, f
    session = sign_in()
    status, info = rpc(session, "SystemService/GetInfo", {})
    assert status == 200, info
    assert version in json.dumps(info), f"not version {version}: {info}"
    status, hosts = rpc(session, "ResourceService/List", {"kind": KIND, "namespace": NAMESPACE})
    assert status == 200 and len(hosts["items"]) == 1, hosts

    # A change must arrive through a stream.
    message = json.dumps({"kind": KIND, "namespace": NAMESPACE,
                          "resourceVersion": hosts["resourceVersion"]}).encode()
    c = http.client.HTTPConnection(*ADDRESS, timeout=20)
    c.request("POST", "/forge.v1alpha1.ResourceService/Watch",
              b"\0" + len(message).to_bytes(4, "big") + message,
              {"Host": HOST, "Origin": f"https://{HOST}", **session,
               "Content-Type": "application/connect+json"})
    stream = c.getresponse()
    assert stream.status == 200, stream.status
    label = f"check={int(time.time())}"
    subprocess.run(["kubectl", "-n", NAMESPACE, "label", "--overwrite", "physicalhost", "e2e-host-1", label],
                   check=True, stdout=subprocess.DEVNULL)
    size = int.from_bytes(stream.read(5)[1:], "big")
    event = json.loads(stream.read(size))
    assert event["type"] == "TYPE_MODIFIED", event
    c.close()
    print(f"    version {version}: page, sign-in, list and live change work")


def wait():
    """After an install the node port, and the way to the gateway behind it,
    take a moment to work: both must answer five times in a row."""
    good = 0
    for _ in range(120):
        try:
            # 401 is the gateway's answer to a request without a session.
            ok = call("GET", "/")[0] == 200 and call("GET", "/auth/session")[0] == 401
        except OSError:
            ok = False
        good = good + 1 if ok else 0
        if good == 5:
            return
        time.sleep(0.5)
    sys.exit("the console does not answer")


def poll(log, step_file):
    """Counts the answers to pages, their script and signed-in data."""
    seen = collections.defaultdict(collections.Counter)
    lock = threading.Lock()

    def step():
        with open(step_file) as f:
            return f.read().strip()

    def count(what):
        with lock:
            seen[step()][what] += 1
            if not what.endswith("200"):
                print(f"{time.strftime('%X')} {what}", file=out, flush=True)

    def pages():
        while step() != "stop":
            try:
                status, _, page = call("GET", "/")
                count(f"page {status}")
                script = re.search(r'src="(main-[^"]+)"', page.decode())
                count(f"script {call('GET', '/' + script[1])[0]}")
            except Exception as e:  # whatever it is, it interrupts people
                count(f"page {type(e).__name__} {e}")
            time.sleep(0.1)

    def data():
        session = None
        while step() != "stop":
            try:
                session = session or sign_in()
                if not session:
                    count("sign-in lost between two gateways")
                    time.sleep(1)
                    continue
                status, _ = rpc(session, "ResourceService/List", {"kind": KIND, "namespace": NAMESPACE})
                count(f"data {status}")
                if status == 401:  # sessions end with the gateway that holds them
                    session = None
                    # The frontend of the old version can keep sending sign-in
                    # and data to different gateways until one stops. Without a
                    # pause this meets the limit of 20 sign-ins a minute.
                    time.sleep(1)
            except Exception as e:
                count(f"data {type(e).__name__} {e}")
            time.sleep(0.1)

    with open(log + ".bad", "w") as out:
        threads = [threading.Thread(target=f) for f in (pages, data)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
    with open(log, "w") as f:
        json.dump(seen, f)


if __name__ == "__main__":
    {"wait": wait, "check": check, "poll": poll}[sys.argv[1]](*sys.argv[2:])
