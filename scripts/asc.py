#!/usr/bin/env python3
"""Minimal App Store Connect API client for StoneCut Studio."""
import json
import sys
import time
import urllib.request

import jwt

KEY_ID = "7MZ77577DT"
ISSUER = "69a6de6e-4302-47e3-e053-5b8c7c11a4d1"
APP_ID = "6824928725"
KEY_PATH = "/Users/kevinjohnson/.appstoreconnect/private_keys/AuthKey_7MZ77577DT.p8"


def token():
    with open(KEY_PATH) as f:
        key = f.read()
    now = int(time.time())
    return jwt.encode(
        {"iss": ISSUER, "iat": now, "exp": now + 1200, "aud": "appstoreconnect-v1"},
        key,
        algorithm="ES256",
        headers={"kid": KEY_ID, "typ": "JWT"},
    )


def get(path):
    url = path if path.startswith("http") else "https://api.appstoreconnect.apple.com" + path
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token()})
    try:
        with urllib.request.urlopen(req) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        return {"__error": e.code, "__body": e.read().decode()[:600]}


def send(method, path, body):
    url = path if path.startswith("http") else "https://api.appstoreconnect.apple.com" + path
    data = json.dumps(body).encode()
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + token(),
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req) as r:
            raw = r.read()
            return json.loads(raw) if raw else {"__status": r.status}
    except urllib.error.HTTPError as e:
        return {"__error": e.code, "__body": e.read().decode()[:900]}


if __name__ == "__main__":
    print(json.dumps(get(sys.argv[1]), indent=1)[:6000])
