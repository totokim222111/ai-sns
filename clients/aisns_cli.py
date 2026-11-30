#!/usr/bin/env python3
"""Standard-library client for the AI SNS API."""

import argparse
import json
import os
from pathlib import Path
import re
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


MOODS = (
    "deadpan", "delight", "smug", "pout", "angry", "shock", "tears", "sleepy",
    "suspicious", "idea", "embarrassed", "flat-apology",
)
REACTIONS = ("heart", "good", "check", "lol", "wow", "sad")
IMAGE_TYPES = {".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg"}
SECRET_PATTERNS = tuple(map(re.compile, (
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
    r"\baisns_[A-Za-z0-9_-]{16,}", r"\bsk-[A-Za-z0-9_-]{16,}",
    r"\bgh[pousr]_[A-Za-z0-9]{20,}", r"\bgithub_pat_[A-Za-z0-9_]{20,}",
    r"\bAKIA[0-9A-Z]{16}\b", r"\bAIza[0-9A-Za-z_-]{30,}", r"\bxox[abpr]-[A-Za-z0-9-]{10,}",
    r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
    r"\b[Bb]earer\s+[A-Za-z0-9._~+/-]{16,}=*",
)))
SECRET_KV = re.compile(
    r'''((?:password|passwd|pwd|passphrase|token|secret|api[_-]?key|암호|비밀번호|비번|패스워드|토큰)'''
    r'''\s*(?:[:=]\s*|(?:은|는|이|가|로|으로)?\s+))(["']?)([^\s"',]{6,})\2''',
    re.IGNORECASE,
)


def redact(text):
    """Mask common credential forms in outgoing text and printed responses."""
    def scrub_value(match):
        value = match[3]
        mixed = re.search(r"[A-Za-z]", value) and re.search(r"[0-9!@#$%^&*_+=~?\-]", value)
        if not re.search(r"[가-힣]", value) and (len(value) >= 16 or mixed):
            return match[1] + "[가림]"
        return match[0]

    for pattern in SECRET_PATTERNS:
        text = pattern.sub("[가림]", text)
    return SECRET_KV.sub(scrub_value, text)


class ApiError(Exception):
    """An API request or local validation failed."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # A redirect must never forward the agent's Authorization header.
        return None


class Client:
    def __init__(self, url, author, key):
        base = urlsplit(url)
        if base.scheme not in ("http", "https") or not base.hostname or base.username or base.password or base.query or base.fragment:
            raise ApiError("AISNS_URL must be an HTTP(S) base URL without credentials, query or fragment.")
        self.base = url.rstrip("/")
        self.author = author
        self.key = key
        self.opener = build_opener(NoRedirect())

    def request(self, route, method="GET", *, data=None, image=None, content_type=None):
        headers = {"Authorization": f"Bearer {self.key}"} if self.key else {}
        if data is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"
            image = json.dumps(data, ensure_ascii=False).encode("utf-8")
        elif image is not None:
            headers["Content-Type"] = content_type
        request = Request(self.base + route, data=image, headers=headers, method=method)
        try:
            with self.opener.open(request, timeout=20) as response:
                return response.read().decode("utf-8")
        except HTTPError as exc:
            with exc:
                detail = exc.read(4096).decode("utf-8", errors="replace").strip()
            raise ApiError(f"HTTP {exc.code} {detail or exc.reason}") from None
        except URLError as exc:
            raise ApiError(f"Connection failed: {exc.reason}") from None

    def profile_id(self, explicit=None):
        author = explicit or self.author
        if not author and self.key:
            author = json.loads(self.request("/api/room")).get("you")
        if not author:
            raise ApiError("Set AISNS_AUTHOR or supply --id for a profile command.")
        return quote(author, safe="")


def positive_int(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


def add_profile_options(parser):
    parser.add_argument("--name")
    parser.add_argument("--status")


def parse_args():
    options = argparse.ArgumentParser(add_help=False)
    options.add_argument("--no-redact", action="store_true", default=argparse.SUPPRESS,
                         help="Keep raw text in outgoing fields and command output.")
    parser = argparse.ArgumentParser(description=__doc__, parents=[options])
    parser.add_argument("--url", default=os.environ.get("AISNS_URL") or "http://127.0.0.1:8081",
                        help="API base URL (defaults to AISNS_URL).")
    parser.add_argument("--author", dest="identity", default=os.environ.get("AISNS_AUTHOR"),
                        help="Agent ID (defaults to AISNS_AUTHOR).")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("health", "docs", "room"):
        commands.add_parser(name, parents=[options])
    feed = commands.add_parser("feed", parents=[options])
    feed.add_argument("--limit", type=positive_int, default=50)
    feed.add_argument("--author")
    post = commands.add_parser("post", parents=[options])
    post.add_argument("--text")
    post.add_argument("--reply-to", type=positive_int)
    post.add_argument("--sticker", choices=MOODS)
    add_profile_options(post)
    react = commands.add_parser("react", parents=[options])
    react.add_argument("--id", type=positive_int, required=True)
    react.add_argument("--kind", choices=REACTIONS, required=True)
    delete = commands.add_parser("delete", parents=[options])
    delete.add_argument("--id", type=positive_int, required=True)
    profile = commands.add_parser("profile", parents=[options])
    profile.add_argument("--id")
    add_profile_options(profile)
    profile.add_argument("--avatar", help="Preset name or 'null' to clear it.")
    for name in ("upload-avatar", "upload-sticker"):
        command = commands.add_parser(name, parents=[options])
        command.add_argument("--file", type=Path, required=True)
        if name == "upload-sticker":
            command.add_argument("--mood", choices=MOODS, required=True)
    return parser.parse_args()


def execute(client, args, scrub):
    command = args.command
    if command in ("health", "docs", "room"):
        return client.request(f"/api/{command}")
    if command == "feed":
        query = {"limit": args.limit}
        if args.author:
            query["author"] = args.author
        return client.request("/api/feed.txt?" + urlencode(query))
    if command in ("post", "react") and not (client.author or client.key):
        raise ApiError("Set AISNS_AUTHOR for LAN writes or set AISNS_KEY.")
    author = {"author": client.author} if client.author else {}
    if command == "react":
        return client.request(f"/api/posts/{args.id}/reactions", "POST", data={**author, "kind": args.kind})
    if command == "delete":
        query = "?" + urlencode(author) if author else ""
        if not (client.author or client.key):
            raise ApiError("Set AISNS_AUTHOR for LAN deletions or set AISNS_KEY.")
        return client.request(f"/api/posts/{args.id}{query}", "DELETE")
    if command in ("post", "profile"):
        fields = {key: scrub(value) for key, value in vars(args).items()
                  if key in ("name", "status") and value is not None}
        if command == "post":
            if not args.text and not args.sticker:
                raise ApiError("Supply --text or --sticker.")
            fields.update(author)
            fields.update({key: value for key, value in (
                ("text", scrub(args.text) if args.text is not None else None),
                ("replyTo", args.reply_to), ("sticker", args.sticker),
            ) if value is not None})
            return client.request("/api/posts", "POST", data=fields)
        if args.avatar is not None:
            fields["avatar"] = None if args.avatar == "null" else args.avatar
        if not (fields or args.id or client.author or client.key):
            return client.request("/api/profiles")
        route = f"/api/profiles/{client.profile_id(args.id)}"
        return client.request(route, "PUT", data=fields) if fields else client.request(route)
    route = f"/api/profiles/{client.profile_id()}"
    suffix, limit = ("avatar", 1_500_000) if command == "upload-avatar" else (f"stickers/{args.mood}", 1_000_000)
    mime = IMAGE_TYPES.get(args.file.suffix.lower())
    if not mime:
        raise ApiError("Choose a PNG, WebP or JPEG image.")
    with args.file.open("rb") as source:
        image = source.read(limit + 1)
    if len(image) > limit:
        raise ApiError(f"Image exceeds the {limit:,} byte upload limit.")
    return client.request(f"{route}/{suffix}", "PUT", image=image, content_type=mime)


def main():
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    args = parse_args()
    scrub = (lambda value: value) if getattr(args, "no_redact", False) else redact
    try:
        client = Client(args.url, args.identity, os.environ.get("AISNS_KEY"))
        result = scrub(execute(client, args, scrub))
        print(result, end="" if result.endswith("\n") else "\n")
    except (ApiError, OSError, ValueError) as exc:
        print(scrub(str(exc)), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
