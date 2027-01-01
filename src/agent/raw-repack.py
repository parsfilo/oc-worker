"""Fixed native verifier. No user code, subprocess, network or archive extraction."""
import base64
import hashlib
import json
import lzma
import os
import re
import resource
import stat
import sys

MAX_INPUT = 4 * 1024 * 1024
MAX_PRIOR = 400_000
MAX_CSV = 400_000
MAX_PACK = 100_000
MAX_REPORT = 400_000
RECIPE = "raw-xz-repack-v1"
NAME = re.compile(r"[A-Za-z0-9_-]{1,100}\.csv")
HASH = re.compile(r"[0-9a-f]{64}")
ART = re.compile(r"art-[0-9a-f]{32}")


def require(test, message):
    if not test:
        raise ValueError(message)


def caps():
    resource.setrlimit(resource.RLIMIT_AS, (160 * 1024 * 1024, 160 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_CPU, (3, 4))
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_REPORT, MAX_REPORT))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NOFILE, (24, 24))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def ref(value, prior=False):
    require(isinstance(value, dict) and set(value) == {"id", "path", "sha256", "bytes"}, "ref shape")
    require(isinstance(value["id"], str) and ART.fullmatch(value["id"]), "artifact id")
    require(isinstance(value["sha256"], str) and HASH.fullmatch(value["sha256"]), "artifact hash")
    require(type(value["bytes"]) is int and 0 < value["bytes"] <= (MAX_PRIOR if prior else MAX_CSV), "artifact size")
    require(value["path"] == "prior-report.md" if prior else isinstance(value["path"], str) and NAME.fullmatch(value["path"]), "artifact path")
    return value


def read_regular(dir_fd, entry):
    fd = os.open(entry["path"], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
    with os.fdopen(fd, "rb") as inp:
        st = os.fstat(inp.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_size == entry["bytes"], "artifact not regular exact bytes")
        data = inp.read(entry["bytes"] + 1)
        require(len(data) == entry["bytes"] and sha(data) == entry["sha256"], "artifact hash mismatch")
        return data


def prior_pack(prior):
    raw = prior.decode("utf-8", "strict")
    require(raw.count("BEGIN-BASE64") == raw.count("END-BASE64") == 1, "pack markers")
    m = re.search(r"(?:^|\n)BEGIN-BASE64\r?\n([A-Za-z0-9+/=\r\n]+)\r?\nEND-BASE64(?:\r?\n|$)", raw)
    require(m is not None, "pack structure")
    lines = m.group(1).splitlines()
    require(bool(lines) and all(len(line) == 100 for line in lines[:-1]) and 0 < len(lines[-1]) <= 100, "base64 line wrap")
    encoded = "".join(lines)
    require(len(encoded) <= (MAX_PACK + 2) // 3 * 4, "pack size")
    packed = base64.b64decode(encoded, validate=True)
    require(0 < len(packed) <= MAX_PACK and base64.b64encode(packed).decode("ascii") == encoded, "noncanonical base64")
    return packed


def octal(field):
    text = field.rstrip(b"\0 ").lstrip(b" ")
    require(bool(text) and re.fullmatch(rb"[0-7]+", text) is not None, "tar octal field")
    return int(text, 8)


def validate_tar(raw, expected):
    require(0 < len(raw) <= MAX_INPUT and len(raw) % 512 == 0, "tar size")
    remaining = dict(expected)
    offset = 0
    while offset + 512 <= len(raw):
        header = raw[offset:offset+512]
        offset += 512
        if header == bytes(512):
            require(offset + 512 <= len(raw) and not any(raw[offset:]), "tar end padding")
            require(not remaining, "tar missing member")
            return
        require(len(remaining) > 0, "tar extra member")
        require(header[156] in (0, 48) and not any(header[157:257]), "tar not plain file")
        require(header[257:262] == b"ustar" and not any(header[345:500]), "tar extension/prefix")
        name_raw = header[:100]
        name = name_raw.split(b"\0", 1)[0].decode("ascii", "strict")
        require(NAME.fullmatch(name) is not None and name in remaining, "tar unexpected member")
        require(not any(name_raw[len(name):]), "tar malformed name")
        require(octal(header[148:156]) == sum(header[:148]) + 8 * 32 + sum(header[156:]), "tar checksum")
        body = remaining.pop(name)
        size = octal(header[124:136])
        padded = (size + 511) // 512 * 512
        require(size == len(body) and offset + padded <= len(raw), "tar member size")
        require(raw[offset:offset+size] == body and not any(raw[offset+size:offset+padded]), "tar member mismatch or nonzero padding")
        offset += padded
    raise ValueError("tar missing end blocks")


def verified_report(packed, entries, csv_data):
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_XZ, memlimit=80 * 1024 * 1024)
    raw = decoder.decompress(packed, max_length=MAX_INPUT+1)
    require(len(raw) <= MAX_INPUT and decoder.eof and not decoder.unused_data, "XZ incomplete, trailing or oversized")
    validate_tar(raw, [(entry["path"], data) for entry, data in zip(entries, csv_data)])
    text = csv_data[1].decode("utf-8", "strict")
    excerpt = text[:25000]
    encoded = base64.b64encode(packed).decode("ascii")
    lines = "\n".join(encoded[i:i+100] for i in range(0,len(encoded),100))
    header = "\n".join(entry["sha256"] + "  " + entry["path"] for entry in entries)
    report = (header+"\nBEGIN-BASE64\n"+lines+"\nEND-BASE64\n```csv\n"+excerpt+"\n```\n").encode("utf-8")
    require(len(report) <= MAX_REPORT, "report size")
    return report, len(excerpt)


def main():
    caps()
    require(len(sys.argv) == 3, "fixed input/output directories")
    raw_plan = sys.stdin.buffer.read(4097)
    require(len(raw_plan) <= 4096, "plan size")
    plan = json.loads(raw_plan)
    require(isinstance(plan, dict) and set(plan) == {"recipe", "digest", "inputs", "prior"} and plan["recipe"] == RECIPE and isinstance(plan["digest"], str) and HASH.fullmatch(plan["digest"]), "recipe plan")
    require(isinstance(plan["inputs"], list) and len(plan["inputs"]) == 2, "exact two inputs")
    inputs = [ref(entry) for entry in plan["inputs"]]
    prior = ref(plan["prior"], True)
    require(len({entry["id"] for entry in inputs+[prior]}) == 3 and len({entry["path"] for entry in inputs}) == 2 and sum(entry["bytes"] for entry in inputs) <= MAX_INPUT - 2048, "distinct bounded inputs")
    infd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    outfd = os.open(sys.argv[2], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        require(set(os.listdir(infd)) == {entry["path"] for entry in inputs+[prior]}, "unexpected input member")
        csv_data = [read_regular(infd,entry) for entry in inputs]
        old = read_regular(infd,prior)
        packed = prior_pack(old)
        report, chars = verified_report(packed,inputs,csv_data)
        require(not os.listdir(outfd), "output directory not empty")
        fd = os.open("report.md", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=outfd)
        with os.fdopen(fd,"wb") as output:
            output.write(report)
        print(json.dumps({"recipe":RECIPE,"digest":plan["digest"],"inputs":inputs,"prior":prior,"packedSha256":sha(packed),"packedBytes":len(packed),"reportSha256":sha(report),"reportBytes":len(report),"excerptChars":chars},separators=(",",":")))
    finally:
        os.close(infd)
        os.close(outfd)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Untrusted archive/parser details and contents never enter runner logs.
        print("deterministic repack rejected", file=sys.stderr)
        sys.exit(1)
