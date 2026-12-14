#!/usr/bin/env python3
"""Remove AI attribution lines from a commit message file, in place (the `commit-msg` hook).

  python3 scripts/strip-ai-trailers.py <message-file> [--comment-char C]

Removes only whole lines that are AI attribution: a `Co-authored-by:` trailer whose name or
address belongs to an AI tool (Claude, Codex, ChatGPT/GPT, Copilot, Cursor, Gemini, ...), and a
"Generated with <tool>" line (with or without the robot emoji and a markdown link). Every other
byte stays as it was; the file is not rewritten when nothing matches. The subject is never
removed: the first non-blank line, and when that line starts with the comment character, also the
first other line of its paragraph (see strip()). A subject that is itself an attribution line,
below a comment line and a blank line, is the one layout where it can go, and git may then abort
the commit for an empty message. Lines after git's scissors line (the diff of `commit -v`) are
left alone.

Never blocks a commit: on any error it leaves the file unchanged, prints one warning line to
stderr and exits 0. Lists of tools and addresses: docs/harness-compatibility.md links here.
"""

import os
import re
import sys
import tempfile

# Tools whose name alone identifies a co-author as AI. "Claude" alone is not here because it is
# also a human first name; Claude Code's own trailer is caught by its address.
AI_NAME = re.compile(
    r"(claude (code|opus|sonnet|haiku|fable|instant)\b.*"
    r"|(openai )?codex( cli)?|chatgpt.*|gpt([-\s]?[0-9o].*)?|openai|anthropic"
    r"|(github )?copilot( agent)?|cursor( agent)?|cursoragent|gemini.*|google gemini.*"
    r"|aider( \(.*\))?|devin ai|google jules|opencode)",
    re.IGNORECASE,
)
# Address domains of AI vendors; a local part from AI_LOCAL there is a bot, anything else
# (a person's address at the vendor) is kept.
AI_DOMAIN = ("anthropic.com", "openai.com", "cursor.com", "cursor.sh", "aider.chat")
AI_LOCAL = re.compile(r"(no-?reply|claude|codex|chatgpt|gpt.*|cursor.*|agent|bot|aider)", re.IGNORECASE)
# GitHub noreply addresses (`[id+]login@users.noreply.github.com`) of AI accounts and apps.
AI_GITHUB_LOGIN = re.compile(
    r"(copilot|claude|codex|.*\b(copilot|claude|codex|openai|chatgpt|gemini|cursor|jules|devin)\b.*\[bot\])",
    re.IGNORECASE,
)
TRAILER = re.compile(r"co-authored-by:[ \t]*(?P<name>[^<\r\n]*?)[ \t]*<(?P<email>[^>\r\n]*)>[ \t\r]*", re.IGNORECASE)

TOOL = r"(claude( code)?|(openai )?codex( cli)?|chatgpt|(github )?copilot|cursor|gemini( cli| code assist)?|aider|opencode|devin)"
# "Generated" must be capitalised, as tools write it, so a wrapped prose line such as
# "generated with Codex" in a body is kept; tool names match in any case.
GENERATED = re.compile(
    r"(\U0001F916[ \t]*)?Generated (with|by|using) "
    r"(?i:(\[" + TOOL + r"\]\([^)\s]*\)|" + TOOL + r"([ \t]*\(?<?https?://[^\s)>]*>?\)?)?))"
    r"[ \t]*\.?[ \t\r]*",
)
SCISSORS = re.compile(rb"^. -{24} >8 -{24}")
# Characters git may pick for `core.commentChar=auto`.
AUTO_COMMENT_CHARS = "#;@!$%^&|:"


def is_ai_coauthor(name: str, email: str) -> bool:
    if AI_NAME.fullmatch(" ".join(name.split())):
        return True
    local, _, domain = email.strip().rpartition("@")
    domain = domain.lower()
    if domain in AI_DOMAIN and AI_LOCAL.fullmatch(local):
        return True
    if domain == "users.noreply.github.com":
        login = local.split("+", 1)[-1]
        return bool(AI_GITHUB_LOGIN.fullmatch(login))
    return False


def is_ai_attribution(line: str) -> bool:
    trailer = TRAILER.fullmatch(line)
    if trailer:
        return is_ai_coauthor(trailer["name"], trailer["email"])
    return bool(GENERATED.fullmatch(line))


def strip(message: bytes, comment_chars: str = "#") -> bytes:
    """Return the message without AI attribution lines, keeping the subject (module docstring)."""
    lines = message.split(b"\n")
    ends = [b"\n"] * (len(lines) - 1) + [b""]
    keep = []
    subject_seen = False
    # The hook cannot see git's cleanup mode, so a first line starting with the comment character
    # may be the subject (`commit -m "#123 Fix x"` keeps it) or a template comment (an edited
    # message drops it). Both readings keep their subject: the first non-blank line, and while
    # its paragraph lasts, the first line in it that does not start with the comment character.
    in_comment_paragraph = False
    in_diff = False
    for raw, end in zip(lines, ends):
        if not in_diff and SCISSORS.match(raw):
            in_diff = True
        text = raw.decode("utf-8", errors="replace")
        if in_diff or text.strip() == "":
            in_comment_paragraph = False
            keep.append(raw + end)
            continue
        is_comment = text[:1] in comment_chars
        if not subject_seen:
            subject_seen = True
            in_comment_paragraph = is_comment
        elif in_comment_paragraph:
            in_comment_paragraph = is_comment
        elif is_ai_attribution(text):
            continue
        keep.append(raw + end)
    return b"".join(keep)


def comment_chars_for(setting: str) -> str:
    if setting == "auto":
        return AUTO_COMMENT_CHARS
    return setting[:1] or "#"


def main(argv) -> int:
    try:
        if len(argv) not in (2, 4) or (len(argv) == 4 and argv[2] != "--comment-char"):
            raise ValueError("usage: strip-ai-trailers.py <message-file> [--comment-char C]")
        path = argv[1]
        chars = comment_chars_for(argv[3] if len(argv) == 4 else "#")
        with open(path, "rb") as handle:
            original = handle.read()
        stripped = strip(original, chars)
        if stripped == original:
            return 0
        directory = os.path.dirname(os.path.abspath(path))
        fd, tmp = tempfile.mkstemp(prefix=".commit-msg-", dir=directory)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(stripped)
            os.chmod(tmp, os.stat(path).st_mode & 0o777)
            os.replace(tmp, path)
        except BaseException:
            os.unlink(tmp)
            raise
    except Exception as err:  # never block a commit
        print(f"commit-msg: AI attribution not stripped ({type(err).__name__}: {err})", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
