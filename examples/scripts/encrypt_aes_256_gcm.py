#!/usr/bin/env python3
"""AIO Downloader example script (command mode): AES-256-GCM encryption in Python.

Command line for Plugins → User scripts → Add script (type "command"):

    python3 /path/to/encrypt_aes_256_gcm.py          (Windows: py -3 C:\\path\\to\\encrypt_aes_256_gcm.py)

Same result as encrypt-aes-256-gcm.js: every file gets its own random 256-bit key and
96-bit IV, the output holds the ciphertext only, and key / IV / auth tag are returned
as hex in `meta` (they end up in the spreadsheet log).

Only the Python standard library is imported. The standard library has no AES, so the
cipher itself comes from OpenSSL's libcrypto, loaded with ctypes: the copy that ships
with Python on Windows, the system library on Linux, a Homebrew / MacPorts build on
macOS. If it cannot be found the script fails with a clear message; set the parameter
`libcrypto` (or the environment variable AIO_LIBCRYPTO) to the library's full path.

Parameters (all optional): obfuscate, suffix, dir - see encrypt-aes-256-gcm.js - and libcrypto.

The file can also decrypt on its own:

    python3 encrypt_aes_256_gcm.py --decrypt <encrypted> <plain> <key-hex> <iv-hex> <tag-hex>
"""

import ctypes
import ctypes.util
import datetime
import glob
import hashlib
import json
import os
import secrets
import sys
import time
from urllib.parse import urlparse

ALGORITHM = "aes-256-gcm"
CHUNK = 1024 * 1024
EVP_CTRL_GCM_SET_IVLEN = 0x9
EVP_CTRL_GCM_GET_TAG = 0x10
EVP_CTRL_GCM_SET_TAG = 0x11


# ---------------------------------------------------------------- protocol

def emit(message):
    """One JSON object per line on stdout, always UTF-8."""
    sys.stdout.buffer.write((json.dumps(message) + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()


def log(message, level="info"):
    emit({"type": "log", "level": level, "message": message})


# ---------------------------------------------------------------- OpenSSL

def load_libcrypto(override=""):
    candidates = [p for p in (override, os.environ.get("AIO_LIBCRYPTO", "")) if p]
    if sys.platform == "win32":
        folders = [os.path.join(sys.base_prefix, "DLLs"), sys.base_prefix]
        try:
            import _ssl  # the OpenSSL DLLs sit next to _ssl.pyd
            folders.insert(0, os.path.dirname(getattr(_ssl, "__file__", "") or ""))
        except ImportError:
            pass
        for folder in folders:
            if folder:
                candidates += sorted(glob.glob(os.path.join(folder, "libcrypto*.dll")), reverse=True)
        candidates += ["libcrypto-3-x64.dll", "libcrypto-3.dll", "libcrypto-1_1-x64.dll", "libcrypto-1_1.dll"]
    elif sys.platform == "darwin":
        # The unversioned /usr/lib/libcrypto.dylib aborts the process on current macOS; never load it.
        candidates += [
            "/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib",
            "/usr/local/opt/openssl@3/lib/libcrypto.3.dylib",
            "/opt/local/lib/libcrypto.3.dylib",
            "/opt/homebrew/opt/openssl@1.1/lib/libcrypto.1.1.dylib",
            "/usr/local/opt/openssl@1.1/lib/libcrypto.1.1.dylib",
        ]
    else:
        found = ctypes.util.find_library("crypto")
        candidates += ([found] if found else []) + ["libcrypto.so.3", "libcrypto.so.1.1"]

    for name in candidates:
        try:
            lib = ctypes.CDLL(name)
        except OSError:
            continue
        if not hasattr(lib, "EVP_aes_256_gcm"):
            continue
        void_p, int_p = ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)
        lib.EVP_CIPHER_CTX_new.restype = void_p
        lib.EVP_CIPHER_CTX_new.argtypes = []
        lib.EVP_CIPHER_CTX_free.restype = None
        lib.EVP_CIPHER_CTX_free.argtypes = [void_p]
        lib.EVP_aes_256_gcm.restype = void_p
        lib.EVP_aes_256_gcm.argtypes = []
        lib.EVP_CipherInit_ex.restype = ctypes.c_int
        lib.EVP_CipherInit_ex.argtypes = [void_p, void_p, void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
        lib.EVP_CIPHER_CTX_ctrl.restype = ctypes.c_int
        lib.EVP_CIPHER_CTX_ctrl.argtypes = [void_p, ctypes.c_int, ctypes.c_int, void_p]
        lib.EVP_CipherUpdate.restype = ctypes.c_int
        lib.EVP_CipherUpdate.argtypes = [void_p, void_p, int_p, ctypes.c_char_p, ctypes.c_int]
        lib.EVP_CipherFinal_ex.restype = ctypes.c_int
        lib.EVP_CipherFinal_ex.argtypes = [void_p, void_p, int_p]
        return lib
    raise RuntimeError(
        "OpenSSL's libcrypto was not found. Install OpenSSL 1.1.1 or 3.x, or set the script "
        "parameter 'libcrypto' (or AIO_LIBCRYPTO) to the full path of the library."
    )


def gcm_file(lib, encrypt, key, iv, src, dst, tag=None, on_bytes=None):
    """Streams src through AES-256-GCM into dst. Returns the tag when encrypting; raises ValueError on a bad tag."""

    def check(ok, what):
        if ok != 1:
            raise RuntimeError("OpenSSL call failed: " + what)

    ctx = lib.EVP_CIPHER_CTX_new()
    if not ctx:
        raise RuntimeError("OpenSSL call failed: EVP_CIPHER_CTX_new")
    try:
        check(lib.EVP_CipherInit_ex(ctx, lib.EVP_aes_256_gcm(), None, None, None, 1 if encrypt else 0), "EVP_CipherInit_ex")
        check(lib.EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, len(iv), None), "set IV length")
        check(lib.EVP_CipherInit_ex(ctx, None, None, key, iv, -1), "set key and IV")
        out = ctypes.create_string_buffer(CHUNK + 32)
        written = ctypes.c_int(0)
        with open(src, "rb") as fin, open(dst, "wb") as fout:
            while True:
                chunk = fin.read(CHUNK)
                if not chunk:
                    break
                check(lib.EVP_CipherUpdate(ctx, out, ctypes.byref(written), chunk, len(chunk)), "EVP_CipherUpdate")
                fout.write(ctypes.string_at(out, written.value))
                if on_bytes:
                    on_bytes(len(chunk))
            if not encrypt:
                expected = ctypes.create_string_buffer(tag, len(tag))
                check(lib.EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, len(tag), expected), "set tag")
            if lib.EVP_CipherFinal_ex(ctx, out, ctypes.byref(written)) != 1:
                if encrypt:
                    raise RuntimeError("OpenSSL call failed: EVP_CipherFinal_ex")
                raise ValueError("Authentication failed: wrong key, IV or tag, or the file was modified.")
            fout.write(ctypes.string_at(out, written.value))
        if not encrypt:
            return None
        result = ctypes.create_string_buffer(16)
        check(lib.EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, result), "get tag")
        return result.raw
    finally:
        lib.EVP_CIPHER_CTX_free(ctx)


# ---------------------------------------------------------------- hook

def is_true(value):
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def render(template, values):
    text = str(template or "")
    for key, value in values.items():
        text = text.replace("{" + key + "}", str(value))
    return text


def transform(request):
    params = request.get("params") or {}
    lib = load_libcrypto(params.get("libcrypto", ""))
    obfuscate = is_true(params.get("obfuscate"))
    suffix = str(params.get("suffix", ".enc"))
    files = request.get("files") or []
    total = sum(max(0, f["size"]) for f in files) or 1
    now = datetime.datetime.now()
    host = urlparse(request["task"]["url"]).hostname or ""
    state = {"done": 0, "last": 0.0}
    outputs = []

    for index, item in enumerate(files):
        name = secrets.token_hex(16) + ".bin" if obfuscate else item["name"] + suffix
        # One folder per input keeps equal names from different sub folders apart.
        folder = os.path.join(request["workDir"], str(index))
        os.makedirs(folder, exist_ok=True)
        output = os.path.join(folder, name)

        def on_bytes(count, label=item["name"]):
            state["done"] += count
            if time.monotonic() - state["last"] < 0.2:
                return
            state["last"] = time.monotonic()
            emit({"type": "progress", "value": state["done"] / total, "message": "Encrypting " + label})

        key = secrets.token_bytes(32)
        iv = secrets.token_bytes(12)
        tag = gcm_file(lib, True, key, iv, item["path"], output, on_bytes=on_bytes)

        extra_dir = render(params.get("dir"), {
            "yyyy": "%04d" % now.year,
            "mm": "%02d" % now.month,
            "dd": "%02d" % now.day,
            "host": host,
            "kind": request["task"]["kind"],
            "task": request["task"]["name"],
            "shard": hashlib.sha256(name.encode("utf-8")).hexdigest()[:2],
        })
        outputs.append({
            "path": output,
            "name": name,
            "dir": "/".join(p for p in (extra_dir, "" if obfuscate else item["dir"]) if p),
            "source": item["path"],
            "meta": {
                "algorithm": ALGORITHM,
                "key": key.hex(),
                "iv": iv.hex(),
                "tag": tag.hex(),
                "originalName": item["name"],
                "originalDir": item["dir"],
                "originalSize": item["size"],
            },
        })
        log("encrypted %s -> %s" % (item["name"], name))

    emit({"type": "progress", "value": 1, "message": "Encryption finished"})
    # The plain files are removed by the app once the result has been validated.
    return {"files": outputs, "deleteInputs": True}


def decrypt_cli(args):
    if len(args) != 5:
        sys.stderr.write("Usage: encrypt_aes_256_gcm.py --decrypt <encrypted> <plain> <key-hex> <iv-hex> <tag-hex>\n")
        return 2
    src, dst, key, iv, tag = args
    partial = dst + ".part"
    try:
        gcm_file(load_libcrypto(), False, bytes.fromhex(key), bytes.fromhex(iv), src, partial, tag=bytes.fromhex(tag))
        os.replace(partial, dst)
    except Exception as err:  # the partial output must never survive a failed check
        if os.path.exists(partial):
            os.remove(partial)
        sys.stderr.write("%s\n" % err)
        return 1
    print("Decrypted %s -> %s" % (src, dst))
    return 0


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--decrypt":
        return decrypt_cli(sys.argv[2:])
    try:
        request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        result = transform(request) if request.get("hook") == "transform" else {}
        result["type"] = "result"
        emit(result)
        return 0
    except Exception as err:
        emit({"type": "error", "message": "%s: %s" % (type(err).__name__, err)})
        return 1


if __name__ == "__main__":
    sys.exit(main())
