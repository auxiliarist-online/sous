"""Try the photo reader (TYL-52) on real pages and keep them as test cases (TYL-194).

    .venv/bin/python scripts/photo_cases.py read page1.jpg [page2.jpg ...]
    .venv/bin/python scripts/photo_cases.py add NAME page1.jpg [...] --source URL --rights NOTE
    .venv/bin/python scripts/photo_cases.py score [NAME ...]

read: send the photos to Google Vision (GOOGLE_VISION_API_KEY in .env) and
print the draft the reader makes of them. Vision's whole answers are kept in
.cache/photos/ (not in git), by the image's hash, so reading a photo again,
after a change to the reader, costs nothing.

add: the same, then save the case to tests/photo_cases/NAME.json: Vision's
answer cut down to what the reader uses (words, their boxes and breaks, the
page size), with the draft as what's expected. Correct "expect" by hand to
what the page says: that's the point of the case. Adding a case again keeps
its "expect". Only add pages that may be
shared (public domain, or a page Sous made); never a copyrighted book's or
blog's page (docs/policies/recipe-sources.md).

score: read every case (or the ones named) and compare the draft with what's
expected: the title, and each ingredient line, matched in order.
"""

import argparse
import asyncio
import base64
import difflib
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

import httpx2 as httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import settings  # noqa: E402
from app.recipes.photos import (  # noqa: E402
    BULLETS,
    VISION_URL,
    Draft,
    blocks_of,
    recipe_from_pages,
)

API = Path(__file__).resolve().parents[1]
CACHE = API / ".cache" / "photos"
CASES = API / "tests" / "photo_cases"


async def _vision(image: bytes) -> dict[str, Any]:
    """Vision's fullTextAnnotation for one image, from the cache if read before."""
    path = CACHE / f"{hashlib.sha256(image).hexdigest()}.raw.json"
    if path.exists():
        return trim(json.loads(path.read_text()))
    if not settings.google_vision_api_key:
        sys.exit("GOOGLE_VISION_API_KEY isn't set")
    body = {
        "requests": [
            {
                "image": {"content": base64.b64encode(image).decode()},
                "features": [{"type": "DOCUMENT_TEXT_DETECTION"}],
                "imageContext": {"languageHints": ["en"]},
            }
        ]
    }
    async with httpx.AsyncClient(timeout=60.0) as client:
        resp = await client.post(
            VISION_URL, json=body, headers={"x-goog-api-key": settings.google_vision_api_key}
        )
    resp.raise_for_status()
    answer = resp.json()["responses"][0]
    if answer.get("error"):
        sys.exit(f"Vision couldn't read it: {answer['error'].get('message')}")
    annotation = answer.get("fullTextAnnotation") or {}
    CACHE.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(annotation))
    return trim(annotation)


def _box(poly: dict[str, Any]) -> dict[str, Any]:
    """A bounding polygon with whole-pixel corners."""
    return {
        "vertices": [
            {"x": int(v.get("x", 0)), "y": int(v.get("y", 0))} for v in poly.get("vertices") or []
        ]
    }


def _trim_word(w: dict[str, Any]) -> dict[str, Any]:
    """A word as its leading bullets (each a symbol, as blocks_of() looks for
    them) and the rest as one symbol, with the break after it and the least
    confidence of its symbols; the word keeps its box and confidence."""
    symbols = w.get("symbols") or []
    lead = 0
    while lead < len(symbols) and symbols[lead].get("text", "") in BULLETS:
        lead += 1
    kept: list[dict[str, Any]] = [
        {"text": s["text"], "confidence": round(float(s.get("confidence", 1.0)), 3)}
        for s in symbols[:lead]
    ]
    rest = symbols[lead:]
    if rest:
        symbol: dict[str, Any] = {
            "text": "".join(s.get("text", "") for s in rest),
            "confidence": round(min(float(s.get("confidence", 1.0)) for s in rest), 3),
        }
        brk = ((rest[-1].get("property") or {}).get("detectedBreak") or {}).get("type")
        if brk:
            symbol["property"] = {"detectedBreak": {"type": brk}}
        kept.append(symbol)
    return {
        "boundingBox": _box(w.get("boundingBox") or {}),
        "confidence": round(float(w.get("confidence", 1.0)), 3),
        "symbols": kept,
    }


def trim(annotation: dict[str, Any]) -> dict[str, Any]:
    """A fullTextAnnotation with only what blocks_of() reads: each word's text
    as one symbol (after any bullets), with its break, box and confidence. A
    case file stays tens of kilobytes a page instead of megabytes."""
    pages = []
    for page in annotation.get("pages") or []:
        blocks = []
        for b in page.get("blocks") or []:
            paragraphs = []
            for p in b.get("paragraphs") or []:
                words = []
                for w in p.get("words") or []:
                    words.append(_trim_word(w))
                paragraphs.append({"words": words})
            blocks.append(
                {
                    "blockType": b.get("blockType", "TEXT"),
                    "boundingBox": _box(b.get("boundingBox") or {}),
                    "paragraphs": paragraphs,
                }
            )
        pages.append({"width": page.get("width"), "height": page.get("height"), "blocks": blocks})
    return {"pages": pages}


def draft_of(annotations: list[dict[str, Any]]) -> Draft:
    """The reader's draft of a recipe's pages."""
    return recipe_from_pages([blocks_of(a) for a in annotations])


def _show(draft: Draft) -> None:
    """Print a draft the way the form would show it."""
    print(f"title: {draft.title}")
    print(
        f"serves {draft.servings}  prep {draft.prep_minutes}  cook {draft.cook_minutes}"
        f"  total {draft.total_minutes}"
    )
    print("ingredients:")
    for line in draft.ingredients:
        print(f"  {'?' if line in draft.unsure else ' '} {line}")
    print("steps:")
    for i, step in enumerate(draft.instructions, 1):
        print(f"  {i}. {step}")
    if draft.skipped:
        print("left out:")
        for text in draft.skipped:
            print(f"    {text[:100]}")


FRACTIONS = {"½": "1/2", "⅓": "1/3", "⅔": "2/3", "¼": "1/4", "¾": "3/4", "⅛": "1/8"}


def _norm(text: str) -> str:
    """An ingredient line compared loosely: spacing and case don't count."""
    return " ".join(text.lower().split())


def _slashed(text: str) -> str:
    """Fractions written with a slash ("1⅓" is "1 1/3"), as Vision often reads them."""
    for glyph, frac in FRACTIONS.items():
        text = re.sub(rf"(\d){glyph}", rf"\1 {frac}", text).replace(glyph, frac)
    return text


def _alike(a: str, b: str) -> bool:
    """Two lines that are the same item: equal, or nearly (Vision misread a
    letter, or wrote "⅓" as "1/3"), so the score measures how lines are put
    together rather than how well Vision reads print."""

    def close(x: str, y: str) -> bool:
        return x == y or difflib.SequenceMatcher(a=x, b=y, autojunk=False).ratio() >= 0.85

    return close(a, b) or close(_slashed(a), _slashed(b))


def score_case(case: dict[str, Any]) -> tuple[float, list[str]]:
    """How well a case reads, from 0 to 1: the share of expected ingredient
    lines read (in any order, since a card's two columns can fairly be read
    either way; a near miss counts), less a share for each line read that
    isn't one, times 0.9 when the title is wrong. With the lines that
    differ, to show."""
    draft = draft_of(case["pages"])
    expect = case["expect"]
    want = [_norm(x) for x in expect["ingredients"]]
    got = [_norm(x) for x in draft.ingredients]
    matched, missing = 0, []
    used: set[int] = set()
    for w in want:
        k = next((k for k in range(len(got)) if k not in used and _alike(w, got[k])), None)
        if k is None:
            missing.append(w)
            continue
        matched += 1
        used.add(k)
    extra = [g for k, g in enumerate(got) if k not in used]
    score = max(0.0, (matched - len(extra)) / max(len(want), 1))
    titles = expect.get("title", "")
    titles = [titles] if isinstance(titles, str) else titles
    notes = []
    if _norm(draft.title) not in {_norm(t) for t in titles}:
        score *= 0.9
        notes.append(f"  title: {draft.title!r} (expected {titles[0]!r})")
    notes += [f"  - {w}" for w in missing] + [f"  + {g}" for g in extra]
    return round(score, 4), notes  # a floor shouldn't depend on float noise


def main() -> None:
    """Read photos, add a case, or score the cases (see the docstring)."""
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="step", required=True)
    read = sub.add_parser("read")
    read.add_argument("images", nargs="+", type=Path)
    add = sub.add_parser("add")
    add.add_argument("name")
    add.add_argument("images", nargs="+", type=Path)
    add.add_argument("--source", required=True, help="where the page comes from")
    add.add_argument("--rights", required=True, help="why it may be kept: public domain, ...")
    score = sub.add_parser("score")
    score.add_argument("names", nargs="*")
    score.add_argument("-v", "--verbose", action="store_true", help="show every case's diff")
    args = ap.parse_args()

    if args.step in ("read", "add"):
        annotations = [asyncio.run(_vision(p.read_bytes())) for p in args.images]
        draft = draft_of(annotations)
        _show(draft)
        if args.step == "add":
            CASES.mkdir(exist_ok=True)
            path = CASES / f"{args.name}.json"
            # Adding a case again (new photos, or a change to trim()) keeps
            # the expected recipe already corrected by hand.
            expect = (
                json.loads(path.read_text())["expect"]
                if path.exists()
                else {"title": draft.title, "ingredients": draft.ingredients}
            )
            case = {
                "source": args.source,
                "rights": args.rights,
                "expect": expect,
                "pages": annotations,
            }
            path.write_text(json.dumps(case, ensure_ascii=False, separators=(",", ":")) + "\n")
            print(f"\nsaved {path.relative_to(API)}: check its expect by hand")
        return

    paths = [CASES / f"{n}.json" for n in args.names] or sorted(CASES.glob("*.json"))
    total = 0.0
    for path in paths:
        result, notes = score_case(json.loads(path.read_text()))
        total += result
        print(f"{result:6.1%}  {path.stem}")
        if notes and (args.verbose or result < 1):
            print("\n".join(notes))
    print(f"{total / max(len(paths), 1):6.1%}  mean of {len(paths)} cases")


if __name__ == "__main__":
    main()
