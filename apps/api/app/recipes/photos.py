"""Read a recipe from photos of a cookbook's pages (TYL-52).

Google Cloud Vision's document text detection reads each page into blocks,
paragraphs and words with their positions. From those, the text is put back
in reading order (a band across the page, then each column top to bottom) and
sorted into a draft: title, servings and times, ingredients (with sections)
and steps. The draft fills the manual-entry form for the user to check;
nothing is saved from here, and the photos aren't kept.

A cookbook page is its author's work: a recipe read from the user's own book
stays private to them, like one they type in (docs/policies/recipe-sources.md).
"""

import base64
import math
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import httpx2 as httpx

from app.config import settings

VISION_URL = "https://vision.googleapis.com/v1/images:annotate"
# Words Vision is less sure of than this make their line "check this".
UNSURE_BELOW = 0.8


class PhotoError(Exception):
    """Vision couldn't read the photos (not set up, or failing)."""


@dataclass
class Line:
    """One line of text on a page, as Vision read it, with its box in upright
    page coordinates (pixels)."""

    text: str
    # Average word height on the page, in pixels: bigger text is a title.
    height: float = 0.0
    # The least sure word on the line (0-1).
    confidence: float = 1.0
    left: float = 0.0
    top: float = 0.0
    right: float = 0.0
    bottom: float = 0.0
    # Starts with a bullet ("■ 2 cups macaroni"): always a new item.
    bullet: bool = False


@dataclass
class Block:
    """A block of text on a page, with its box (upright pixels) and its
    paragraphs, each a list of lines, and the size of the page it's on."""

    left: float
    top: float
    right: float
    bottom: float
    paragraphs: list[list[Line]] = field(default_factory=list)
    page_width: float = 0.0
    page_height: float = 0.0


@dataclass
class Draft:
    """A recipe read from photos, for the manual-entry form to show."""

    title: str = ""
    servings: float | None = None
    prep_minutes: int | None = None
    cook_minutes: int | None = None
    total_minutes: int | None = None
    # One per line; a line ending in ":" starts a section, as in the form.
    ingredients: list[str] = field(default_factory=list)
    instructions: list[str] = field(default_factory=list)
    # Lines to check: read with low confidence, or hard to place.
    unsure: list[str] = field(default_factory=list)
    # Text left out: the author's introduction, notes, page furniture.
    skipped: list[str] = field(default_factory=list)


async def record_read(user_id: str, pages: int) -> bool:
    """Count a read of `pages` pages against the limits (Vision's free tier
    for everyone, and a day's worth per user). False when it would pass one;
    nothing is counted then."""
    key = settings.supabase_service_role_key
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(
                f"{settings.supabase_url}/rest/v1/rpc/record_photo_read",
                headers={"apikey": key, "Authorization": f"Bearer {key}"},
                json={
                    "p_user": user_id,
                    "p_pages": pages,
                    "p_month_cap": settings.photo_pages_per_month,
                    "p_day_cap": settings.photo_pages_per_day,
                },
            )
    except httpx.HTTPError as exc:
        raise PhotoError(f"couldn't count the read: {exc}") from exc
    if resp.status_code != 200:
        raise PhotoError(f"record_photo_read failed: {resp.status_code} {resp.text[:300]}")
    return bool(resp.json())


async def read_pages(images: list[bytes]) -> list[list[Block]]:
    """Each photo's blocks, as Vision reads them. One request for all pages."""
    if not settings.google_vision_api_key:
        raise PhotoError("GOOGLE_VISION_API_KEY isn't set")
    body = {
        "requests": [
            {
                "image": {"content": base64.b64encode(img).decode()},
                "features": [{"type": "DOCUMENT_TEXT_DETECTION"}],
                "imageContext": {"languageHints": ["en"]},
            }
            for img in images
        ]
    }
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            # The key goes in a header, so it stays out of logged URLs.
            resp = await client.post(
                VISION_URL, json=body, headers={"x-goog-api-key": settings.google_vision_api_key}
            )
    except httpx.HTTPError as exc:
        raise PhotoError(f"Vision unreachable: {exc}") from exc
    if resp.status_code != 200:
        raise PhotoError(f"Vision answered {resp.status_code}: {resp.text[:300]}")
    pages = []
    for r in resp.json().get("responses") or []:
        if r.get("error"):
            raise PhotoError(f"Vision couldn't read a page: {r['error'].get('message')}")
        pages.append(blocks_of(r.get("fullTextAnnotation") or {}))
    return pages


# ---------------------------------------------------------------------------
# Layout: Vision's words, turned upright and put back into lines and blocks.

Point = tuple[float, float]


def _points(poly: dict[str, Any]) -> list[Point]:
    """A Vision bounding polygon's corners, as given (in reading order: top
    left, top right, bottom right, bottom left of the text)."""
    return [(float(v.get("x", 0)), float(v.get("y", 0))) for v in poly.get("vertices") or []]


def _upright(page: dict[str, Any]) -> tuple[Callable[[Point], Point], float, float]:
    """How to turn a page's points upright: the way most words run is "left
    to right". Returns the transform and the upright page's width and height,
    so a photo taken sideways or upside down reads like any other."""
    votes = [0, 0, 0, 0]
    for b in page.get("blocks") or []:
        for p in b.get("paragraphs") or []:
            for w in p.get("words") or []:
                pts = _points(w.get("boundingBox") or {})
                if len(pts) == 4:
                    dx, dy = pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]
                    if dx or dy:
                        votes[round(math.atan2(dy, dx) / (math.pi / 2)) % 4] += 1
    cos, sin = [(1, 0), (0, 1), (-1, 0), (0, -1)][votes.index(max(votes))]

    def turn(pt: Point) -> Point:
        """Rotate so the text runs along +x and lines stack along +y."""
        return pt[0] * cos + pt[1] * sin, -pt[0] * sin + pt[1] * cos

    w, h = float(page.get("width") or 0), float(page.get("height") or 0)
    corners = [turn(c) for c in ((0, 0), (w, 0), (0, h), (w, h))]
    ox, oy = min(c[0] for c in corners), min(c[1] for c in corners)

    def upright(pt: Point) -> Point:
        """A point in upright page coordinates."""
        x, y = turn(pt)
        return x - ox, y - oy

    width = max(c[0] for c in corners) - ox
    height = max(c[1] for c in corners) - oy
    return upright, width, height


@dataclass
class _Word:
    """One Vision word in upright page coordinates, with its text, height,
    confidence and how it breaks (space or hyphen), for building lines."""

    text: str
    left: float
    top: float
    right: float
    bottom: float
    height: float
    confidence: float
    # Vision saw a space (or a line end) after it.
    spaced: bool
    # Broken across lines with a hyphen.
    hyphen: bool
    # A bullet came before it (and was left out of its text).
    bullet: bool = False
    # The middle of its left and right ends, to follow a sloping line.
    start: Point = (0.0, 0.0)
    end: Point = (0.0, 0.0)


# What a list's bullets read as: these start an item and aren't its text.
BULLETS = frozenset("■□▪▫●•◦○◆◇♦►▶▸➤➢✓✔☐▢❑❏⚫⚪‣∙◉")


def _word(w: dict[str, Any], upright: Callable[[Point], Point]) -> _Word | None:
    """One Vision word, upright, with its true height (the box's side, which
    stays right on curved or tilted text). Bullets in front ("■2") are left
    out of its text and its confidence (Vision is rarely sure of a bullet),
    and noted; a word that's only bullets has empty text."""
    symbols = w.get("symbols") or []
    lead = 0
    while lead < len(symbols) and symbols[lead].get("text", "") in BULLETS:
        lead += 1
    text, brk, sure = "", None, []
    for s in symbols[lead:]:
        text += s.get("text", "")
        brk = ((s.get("property") or {}).get("detectedBreak") or {}).get("type")
        if "confidence" in s:
            sure.append(float(s["confidence"]))
    bullet = lead > 0 or text[:1] in BULLETS
    text = text.lstrip("".join(BULLETS))
    if not text and not bullet:
        return None
    raw = _points(w.get("boundingBox") or {})
    pts = [upright(p) for p in raw] or [(0.0, 0.0)]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    if len(raw) == 4:
        height = math.dist(raw[0], raw[3])
        start = ((pts[0][0] + pts[3][0]) / 2, (pts[0][1] + pts[3][1]) / 2)
        end = ((pts[1][0] + pts[2][0]) / 2, (pts[1][1] + pts[2][1]) / 2)
    else:
        height = max(ys) - min(ys)
        start, end = (min(xs), (min(ys) + max(ys)) / 2), (max(xs), (min(ys) + max(ys)) / 2)
    return _Word(
        text=text,
        left=min(xs),
        top=min(ys),
        right=max(xs),
        bottom=max(ys),
        height=height,
        confidence=min(sure) if sure else float(w.get("confidence", 1.0)),
        spaced=brk in ("SPACE", "SURE_SPACE", "EOL_SURE_SPACE", "LINE_BREAK"),
        hyphen=brk == "HYPHEN",
        bullet=bullet,
        start=start,
        end=end,
    )


def _words(raw: list[dict[str, Any]], upright: Callable[[Point], Point]) -> list[_Word]:
    """A paragraph's words, upright; a bullet read as a word of its own marks
    the word after it instead."""
    out: list[_Word] = []
    pending = False
    for w in raw:
        word = _word(w, upright)
        if word is None:
            continue
        if not word.text:
            pending = True
            continue
        word.bullet = word.bullet or pending
        pending = False
        out.append(word)
    return out


def _lines(words: list[_Word]) -> list[Line]:
    """A paragraph's words put into lines by following each line along the
    page, word to word, so a sloping or curving line stays one line (Vision
    can put a line's last word on the next one), each read left to right."""
    rows: list[list[_Word]] = []
    for w in words:
        best, best_dy = None, math.inf
        for row in rows:
            last = row[-1]
            size = max(w.height, last.height, 1.0)
            gap = w.start[0] - last.end[0]
            dy = abs(w.start[1] - last.end[1])
            if -0.5 * size <= gap <= 3 * size and dy < 0.45 * size and dy < best_dy:
                best, best_dy = row, dy
        if best is None:
            rows.append([w])
        else:
            best.append(w)
    out = []
    for row in rows:
        row.sort(key=lambda w: w.left)
        text = ""
        for i, w in enumerate(row):
            text += w.text + ("-" if w.hyphen and i == len(row) - 1 else "")
            if w.spaced and i < len(row) - 1:
                text += " "
        text = re.sub(r"\s+", " ", text).strip()
        if text:
            out.append(
                Line(
                    text=text,
                    # The middle word's: a brace or a bracket beside the
                    # words ("Carrot } ½ cup each") doesn't make it a title.
                    height=sorted(w.height for w in row)[len(row) // 2],
                    confidence=min(w.confidence for w in row),
                    left=min(w.left for w in row),
                    top=min(w.top for w in row),
                    right=max(w.right for w in row),
                    bottom=max(w.bottom for w in row),
                    bullet=row[0].bullet,
                )
            )
    return sorted(out, key=lambda ln: ln.top)


def blocks_of(annotation: dict[str, Any]) -> list[Block]:
    """Vision's fullTextAnnotation for one page, as upright blocks of
    paragraphs of lines, with each line's box, height and confidence."""
    blocks = []
    for page in annotation.get("pages") or []:
        upright, width, height = _upright(page)
        for b in page.get("blocks") or []:
            if b.get("blockType", "TEXT") != "TEXT":
                continue
            pts = [upright(p) for p in _points(b.get("boundingBox") or {})] or [(0.0, 0.0)]
            block = Block(
                left=min(p[0] for p in pts),
                top=min(p[1] for p in pts),
                right=max(p[0] for p in pts),
                bottom=max(p[1] for p in pts),
                page_width=width,
                page_height=height,
            )
            for p in b.get("paragraphs") or []:
                lines = _lines(_words(p.get("words") or [], upright))
                if lines:
                    block.paragraphs.append(lines)
            if block.paragraphs:
                blocks.append(block)
    return blocks


def reading_order(blocks: list[Block]) -> list[Block]:
    """Blocks in the order a person reads them, by cutting the page at clear
    gaps: into columns where a gap runs top to bottom, otherwise into bands
    where one runs across, and the same within each part. A title across two
    columns is read first; a two-page spread is read a page at a time."""
    if len(blocks) <= 1:
        return list(blocks)
    columns = _split(blocks, across=False)
    if len(columns) > 1:
        cut = _aligned_headings(columns)
        if cut is not None:
            # Sections side by side ("Dough" | "Other Layers"): read the rows
            # of sections in turn, so a list carried into the next column
            # stays under its heading.
            upper = [b for b in blocks if b.bottom <= cut]
            lower = [b for b in blocks if b.bottom > cut]
            return reading_order(upper) + reading_order(lower)
        return [b for col in columns for b in reading_order(col)]
    bands = _split(blocks, across=True)
    if len(bands) == 1:
        return sorted(blocks, key=lambda b: (b.top, b.left))
    # Bands that each have columns are one stretch of columns (a cut across
    # them would read the columns side by side, a row at a time): keep them
    # together, so each column is read through.
    # A header row (a card's title beside its author) isn't a stretch of
    # columns, though it has two parts: it's read before what's below.
    regions: list[list[Block]] = []
    in_columns = False
    for band in bands:
        has_columns = len(_split(band, across=False)) > 1 and not _header_row(band)
        if regions and has_columns and in_columns:
            regions[-1].extend(band)
        else:
            regions.append(list(band))
        in_columns = has_columns
    if len(regions) == 1:
        regions = bands
    return [b for region in regions for b in reading_order(region)]


def _aligned_headings(columns: list[list[Block]]) -> float | None:
    """Where to cut a page across when section headings in two columns sit
    on one row (the top of the highest such row below the columns' first
    text), so no block crosses the cut; None when there's no such row."""

    def headings(col: list[Block]) -> list[Line]:
        out = []
        for b in col:
            for p in b.paragraphs:
                ln = p[0]
                if (
                    len(ln.text.split()) <= 4
                    and not QUANTITY.match(ln.text)
                    and re.match(r"[A-Z]", ln.text)
                    and not ln.text.endswith(".")
                ):
                    out.append(ln)
        return out

    found = [headings(c) for c in columns]
    tops = min(b.top for c in columns for b in c)
    for i, left in enumerate(found):
        for right in found[i + 1 :]:
            for a in left:
                for b in right:
                    size = max(a.height, b.height, 1.0)
                    if abs(_middle(a) - _middle(b)) < 0.5 * size and a.top - tops > 2 * size:
                        cut = min(a.top, b.top) - 0.25 * size
                        crossing = any(blk.top < cut < blk.bottom for col in columns for blk in col)
                        if not crossing:
                            return cut
    return None


def _header_row(band: list[Block]) -> bool:
    """A band of one row of text with no ingredient in it: a title and a
    byline ("POUND CAKE … B. Tate"), not a row of a two-column list."""
    lines = [ln for b in band for p in b.paragraphs for ln in p]
    one_row = all(ln.top < o.bottom and o.top < ln.bottom for ln in lines for o in lines)
    return one_row and not any(QUANTITY.match(ln.text) for ln in lines)


def _split(blocks: list[Block], across: bool) -> list[list[Block]]:
    """Blocks split at every gap no block crosses: vertical gaps (columns),
    or with `across`, horizontal ones (bands)."""

    def span(b: Block) -> tuple[float, float]:
        return (b.top, b.bottom) if across else (b.left, b.right)

    parts: list[list[Block]] = []
    reach = -math.inf
    for b in sorted(blocks, key=lambda b: span(b)[0]):
        start, end = span(b)
        if parts and start <= reach:
            parts[-1].append(b)
        else:
            parts.append([b])
        reach = max(reach, end)
    return parts


# ---------------------------------------------------------------------------
# Sorting the text into a recipe.

QUANTITY = re.compile(
    r"^\s*(?:[-–•*▢☐□]\s*)?"
    # "About ½ bunch radishes", "Scant 1 cup": a hedge before a number.
    r"(?:(?:about|approx\.?|approximately|roughly|scant|heaping|generous)\s+(?=[\d½⅓⅔¼¾⅛⅜⅝⅞]))?"
    r"(?:\d+(?:[.,/]\d+)?|[½⅓⅔¼¾⅛⅜⅝⅞]"
    r"|(?:a|an|one|two|three|four|five|six|eight|twelve|half|a few|several|pinch|"
    r"dash|handful|large|small|medium|juice of|zest of)\b"
    # A unit with its amount lost ("cup rice": Vision missed a stacked ½).
    r"|(?:cups?|cupfuls?|tablespoons?|tablespoonfuls?|teaspoons?|teaspoonfuls?|tbsp|tsp|"
    r"pounds?|lbs?|ounces?|ozs?|pints?|quarts?|qts?|c|t)\.?(?=\s+(?-i:[a-z])))",
    re.I,
)
# An item whose amount Vision lost: to check.
UNIT_FIRST = re.compile(
    r"^\s*(?:cups?|cupfuls?|tablespoons?|tablespoonfuls?|teaspoons?|teaspoonfuls?|tbsp|tsp|"
    r"pounds?|lbs?|ounces?|ozs?|pints?|quarts?|qts?|c|t)\.?(?=\s+(?-i:[a-z]))",
    re.I,
)
_DURATION = (
    r"\W{0,3}(?:about|approx\.?|approximately|around)?\s*"
    r"(\d+)(?:\s*(?:to|-|–)\s*(\d+))?\s*(h|hrs?|hours?|m|mins?|minutes?)\b"
    r"(?:\s*(?:and\s*)?(\d+)\s*(?:m|mins?|minutes?)\b)?"
)
TIMES = {
    "prep": re.compile(r"\bprep(?:aration)?(?: time)?" + _DURATION, re.I),
    "cook": re.compile(r"\b(?:cook(?:ing)?|bak(?:e|ing))(?: time)?" + _DURATION, re.I),
    "total": re.compile(r"(?:\b(?:total|ready in)(?: time)?|^\W*time\b)" + _DURATION, re.I),
}
SERVES = [
    re.compile(r"\bserv(?:es|ings?)\b\D{0,10}?(\d+(?:\.\d+)?)", re.I),
    # "Sufficient for 3 or 4 persons" (old English books), "Sirve: 6 porciones".
    re.compile(r"\b(?:sufficient for|sirve)\D{0,4}?(\d+)", re.I),
    re.compile(r"\b(\d+(?:\.\d+)?)\s+servings?\b", re.I),
    # "Makes 4", "Makes 6 portions"; not "Makes about 8 cups" or "one 9-inch pie".
    re.compile(r"\b(?:makes|yields?)\s+(\d+)\s*(?:servings?|portions?|people)?\s*\W*$", re.I),
]
# A line of servings and times ("Serves 6", "Prep time: about 1 hour").
META = re.compile(
    r"^\W*(?:serves|servings|makes|yields?|prep|preparation|cook|cooking|bake|baking|"
    r"total|ready in|active|time|sufficient|sirve)\b",
    re.I,
)
# A panel's servings on a line of their own ("8 servings", beside "Yield:").
SERVINGS_ONLY = re.compile(r"^\W*(\d+(?:\.\d+)?)\s+(?:servings?|portions?|porciones)\W*$", re.I)
YIELD = re.compile(r"^\W*(?:serves|servings|makes|yields?)\b", re.I)
INGREDIENTS_HEAD = re.compile(r"^(?:ingredients?|you(?:'|’)ll need|you will need)\s*:?$", re.I)
STEPS_HEAD = re.compile(
    r"^(?:method|directions?|instructions?|preparation|to make|steps?)\s*:?$", re.I
)
# "3. Add the lentils", "Step 2)", and lettered steps: "(a) Skin the almonds".
STEP_NUMBER = re.compile(r"^\s*(?:(?:step\s*)?\d+[.)]|\([a-h]\))\s+", re.I)
SECTION = re.compile(r"^(?:for the|for)\b.{1,40}$", re.I)
# A heading among the steps that's part of them ("For the sauce", "To finish").
SUBSTEP = re.compile(r"^(?:for|to)\b", re.I)
# How steps start ("Stir until smooth"); a line in an ingredient list without
# an amount names a food instead ("Salt and pepper").
STEP_VERB = re.compile(
    r"^(?:add|bake|beat|blend|boil|bring|chop|combine|cook|cover|cut|drain|fold|fry|"
    r"heat|let|mix|place|pour|preheat|put|reduce|remove|roast|saut[eé]|season|serve|"
    r"set|simmer|sprinkle|spread|stir|toss|transfer|turn|whisk)\b",
    re.I,
)
# A wrapped ingredient's second line that only says how to prepare it
# ("finely chopped", "peeled and diced", "cut into 1-inch pieces", "plus more
# for serving"). "chopped tomatoes" names a food after it: an item of its own.
PREP_WORD = re.compile(
    r"^(?:\w{3,}ly|chopped|minced|diced|sliced|grated|shredded|peeled|seeded|halved|"
    r"quartered|cubed|softened|melted|divided|drained|rinsed|trimmed|torn|cut|and|or)$",
    re.I,
)
# What can follow the preparation words and still be preparation.
PREP_TAIL = re.compile(r"^(?:(?:into|for|to|at|until|in|if|as|about|plus)\b|\(|,|$)", re.I)


def _only_preparation(text: str) -> bool:
    """Whether a line is all preparation, with no food named: "finely
    chopped", "plus more for serving", but not "chopped tomatoes"."""
    if re.match(r"^(?:plus|to taste|for (?:serving|garnish))\b", text, re.I):
        return True
    words = re.findall(r"[\w-]+|[(,]", text)
    n = 0
    while n < len(words) and PREP_WORD.match(words[n]):
        n += 1
    return n > 0 and bool(PREP_TAIL.match(" ".join(words[n:])))


# A nutrition panel's labels ("Calories", "Total Fat", "Serving size"): the
# panel isn't part of the recipe, and its numbers aren't ingredients.
NUTRITION_LABEL = re.compile(
    r"\b(?:calories|(?:total |saturated |trans )?fat|cholesterol|sodium|(?:total |dietary )?fiber|"
    r"protein|(?:total )?carbohydrates?|(?:added |total )?sugars?|potassium|calcium|iron|"
    r"vitamin [a-z]|serving size|amount per serving|nutrition(?: facts| information)?|"
    r"(?:% )?daily value|per serving|kcal|cal)\b",
    re.I,
)
# A number on its own, or with a nutrient's unit ("200", "4 g", "34 mg", "8%").
NUMBER_ONLY = re.compile(r"^\W*\d[\d,.]*\s*(?:g|mg|mcg|µg|kcal|cal|%)?\W*$", re.I)


def _nutrition(text: str) -> bool:
    """A line of a nutrition panel: labels and amounts, nothing else ("Total
    Fat 3 g", "Calories", "1,315 mg"); not "8 servings" or "1 egg"."""
    if NUMBER_ONLY.match(text) or re.match(
        r"^\W*(?:serving size|amount per serving|nutrition (?:facts|information))\b", text, re.I
    ):
        return True
    rest = NUTRITION_LABEL.sub(" ", text)
    if rest == text:
        return False
    rest = re.sub(r"\b\d[\d,.]*\s*(?:g|mg|mcg|µg|%)?(?!\w)", " ", rest)
    # Any other word, even a unit ("1 c sugar"), makes it an ingredient.
    return not re.search(r"[A-Za-z]", rest)


# A line ending mid-phrase: the next line carries on.
OPEN_END = re.compile(r"(?:[,(/\-–—]|\b(?:or|and|of|with|to|for|in|plus|a|the))$", re.I)


def _minutes(m: re.Match[str]) -> int:
    """Minutes from a duration match: "1 hour 15 min" is 75, and "30 to 40
    minutes" is 40 (planning for the longer)."""
    n = int(m.group(2) or m.group(1))
    total = n * 60 if m.group(3).lower().startswith("h") else n
    return total + (int(m.group(4)) if m.group(4) else 0)


def _is_heading(text: str) -> bool:
    """A short line that names a part: "For the sauce:", "TO SERVE"."""
    words = text.split()
    if not words or len(words) > 6:
        return False
    return text.endswith(":") or (text.isupper() and len(text) > 2) or bool(SECTION.match(text))


def _ingredientish(text: str) -> bool:
    """A short line that starts with an amount: "2 tbsp olive oil". ("3. Add
    the lentils" is a step, though it starts with a number.)"""
    return (
        bool(QUANTITY.match(text))
        and not STEP_NUMBER.match(text)
        and len(text) <= 90
        and len(text.split()) <= 15
    )


def _clean(blocks: list[Block]) -> list[Block]:
    """A page's blocks without what isn't the page itself, and with stray
    words put back: a word or two Vision set apart that ends a line in
    another block ("… ground black" | "pepper") rejoins it; a strip of word
    fragments beside the text (the facing page, cut off by the frame) goes."""
    lines = [ln for b in blocks for p in b.paragraphs for ln in p]
    full = [ln for ln in lines if len(ln.text.split()) >= 4]
    text_left = min((ln.left for ln in full), default=-math.inf)
    text_right = max((ln.right for ln in full), default=math.inf)
    kept = []
    for b in blocks:
        own = [ln for p in b.paragraphs for ln in p]
        words = sum(len(ln.text.split()) for ln in own) / max(len(own), 1)
        outside = b.left >= text_right - 5 or b.right <= text_left + 5
        if outside and words <= 2.5:
            continue
        if len(own) == 1 and len(own[0].text.split()) <= 2:
            stray = own[0]
            size = max(stray.height, 1.0)
            for ln in lines:
                if (
                    ln is not stray
                    and not _is_heading(stray.text)
                    and not INGREDIENTS_HEAD.match(stray.text)
                    and not STEPS_HEAD.match(stray.text)
                    # Word spacing, well under a column gutter.
                    and 0 <= stray.left - ln.right < size
                    and abs((ln.top + ln.bottom) / 2 - (stray.top + stray.bottom) / 2) < 0.6 * size
                ):
                    ln.text = f"{ln.text} {stray.text}"
                    ln.right = stray.right
                    break
            else:
                kept.append(b)
            continue
        kept.append(b)
    return kept


def _furniture_line(ln: Line, b: Block, page: list[Line]) -> bool:
    """A page number, a running head or footer ("155 Frittatas", "Pâte à
    Choux | 47"), or a rule of dots: not part of the recipe. A short line with
    a page number counts when it's the topmost or bottommost text on the page
    and set apart from the rest by a gap. That's measured against the text,
    not the photo's edge, which may show the table below the book. A tightly
    framed last ingredient has no gap above it, so it isn't a footer."""
    text = ln.text
    if len(re.sub(r"\W", "", text)) < 2 or re.fullmatch(r"\W*\d{1,4}\W*", text):
        return True  # a page number, a rule, or a mark misread as a letter
    if len(text.split()) > 6 or text.endswith("."):
        return False
    # The book's name or chapter in Title Case, with no number on the line
    # ("Heart Healthy Home Cooking"): a footer at the bottom, or a running head
    # beside the page number. Not "Salt to taste" or "Animal crackers".
    row = [o for o in page if o is not ln and o.top < ln.bottom and ln.top < o.bottom]
    folio = any(re.fullmatch(r"\W*\d{1,4}\W*", o.text) for o in row)
    named = _title_cased(text)
    if not re.search(r"\b\d{1,4}\b", text) and not named and not (folio and text.isupper()):
        return False
    # "1 cup olive oil", "2 eggs": an amount then a lower-case word is an
    # ingredient, however far below the rest it sits. A folio's words are
    # capitalized ("155 Frittatas").
    if re.match(r"^\W*[\d½¼¾⅓⅔⅛/.\s–-]+\s*[a-z]", text):
        return False
    gap = 1.5 * max(ln.height, 1.0)
    # Lines beside it on the same row (a folio split into two blocks) don't count.
    others = [o for o in page if o is not ln and not (o.top < ln.bottom and ln.top < o.bottom)]
    if len(others) < 2:
        return False  # a footer sits below a body of text, not beside a title
    if not any(o.bottom <= ln.top for o in others):
        # Nothing above it, and set apart from the text below. A running head
        # without a number on it has one beside it, or it could be the title.
        if named and not re.search(r"\b\d{1,4}\b", text) and not folio:
            return False
        # Beside a page number, a running head needs less of a gap.
        return min(o.top for o in others) - ln.bottom >= (
            0.8 * max(ln.height, 1.0) if folio else gap
        )
    if not any(o.top >= ln.bottom for o in others):
        return ln.top - max(o.bottom for o in others) >= gap
    return False


def _title_cased(text: str) -> bool:
    """Words of a name in Title Case: two or more, each long word capitalized
    ("Heart Healthy Home Cooking", "Side Dishes")."""
    words = re.findall(r"[A-Za-z][\w'’-]*", text)
    long = [w for w in words if len(w) >= 4]
    return len(words) >= 2 and bool(long) and all(w[0].isupper() for w in long)


def _panel(lines: list[Line]) -> set[int]:
    """The lines (ids) of a nutrition panel on a page: its labels, and what
    sits beside them on their rows ("8 servings", "½ breast or 2", "0 g"),
    and the lines wrapped under those."""
    labels = [ln for ln in lines if _nutrition(ln.text) and re.search(r"[A-Za-z]{2}", ln.text)]
    if len(labels) < 3:
        return set()
    out = {id(ln) for ln in labels}
    for label in labels:
        size = max(label.height, 1.0)
        for ln in lines:
            beside = ln.top < label.bottom and label.top < ln.bottom
            if beside and 0 <= ln.left - label.right < 8 * size:
                out.add(id(ln))
    # A value wrapped onto a second line ("small drumsticks"), straight below.
    for ln in lines:
        if id(ln) in out:
            continue
        for v in lines:
            if (
                id(v) in out
                and v not in labels
                and abs(ln.left - v.left) < 0.5 * max(v.height, 1.0)
                and 0 <= ln.top - v.bottom < 0.8 * max(v.height, 1.0)
                and not any(
                    o.top < ln.bottom and ln.top < o.bottom for o in labels
                )  # its row has no label of its own
            ):
                out.add(id(ln))
                break
    # A panel gives amounts; nutrient words alone ("sugar", "fat") are not one.
    if not any(re.search(r"\d", ln.text) for ln in lines if id(ln) in out):
        return set()
    return out


def _continues(
    prev: Line, ln: Line, margin: float, right: float = math.inf, lower_items: bool = False
) -> bool:
    """Whether a line carries on the one before rather than starting a new
    item: indented (a hanging indent), starting with a bracket, starting in
    lower case (unless this list's items do, `lower_items`, and it doesn't
    start with a preparation like "finely chopped"), after a line that
    ends mid-phrase or with a bracket open, or after one that runs to the
    column's edge (a narrow column wraps nearly
    every item) when it doesn't start with an amount itself."""
    text = ln.text
    size = max(ln.height, 1.0)
    if ln.bullet:
        return False
    if SEASONING.match(text) or re.match(r"^(?:salt|pepper)\b.{0,25}\bto taste\b", text, re.I):
        return False  # "Salt to taste", "Cooking spray": an item of its own
    if ln.left - margin > 0.8 * size:
        return True
    # Lower case carries on, unless this list starts its items in lower case
    # ("a pinch of salt", "ground black pepper"); even then, a line that starts
    # by saying how to prepare it ("finely chopped") carries on.
    if text[:1] in "([" or (text[:1].islower() and (not lower_items or _only_preparation(text))):
        return True
    if OPEN_END.search(prev.text) or prev.text.count("(") > prev.text.count(")"):
        return True
    return prev.right >= right - 1.5 * size and not QUANTITY.match(text)


def _join(lines: list[Line], keep_hyphens: bool = False) -> str:
    """Lines as one text. A word broken with a hyphen at a line's end is
    mended in prose ("rap-idly"); in an ingredient the hyphen is more likely
    the word's own ("store-bought", "flat-leaf"), so it stays. Before a
    capital it is always the word's own ("Whole-" "Wheat Spaghetti")."""
    text = ""
    for ln in lines:
        if text.endswith("-") and ln.text[:1].islower():
            text = (text if keep_hyphens else text[:-1]) + ln.text
        elif re.search(r"\w-$", text) and ln.text[:1].isupper():
            text += ln.text
        else:
            text = f"{text} {ln.text}".strip()
    return text


def _mostly_amounts(lines: list[Line]) -> bool:
    """A paragraph most of whose lines start with an amount: an ingredient
    list, as opposed to prose."""
    return sum(bool(QUANTITY.match(ln.text)) for ln in lines) * 2 > len(lines)


def _lower_items(lines: list[Line]) -> bool:
    """Whether a list starts its items in lower case ("about 8 cups…", "a pinch
    of…"): then a lower-case line isn't a sign of a wrapped one."""
    return any(ln.text[:1].islower() and QUANTITY.match(ln.text) for ln in lines)


def _items(
    lines: list[Line], right: float = math.inf, lower_items: bool | None = None
) -> list[tuple[str, list[Line]]]:
    """A paragraph split into items: a new one starts at each line that
    doesn't carry on the one before. `right` is the column's right edge;
    `lower_items` says whether the list starts items in lower case (worked out
    from these lines when not given)."""
    margin = min(ln.left for ln in lines)
    lower = _lower_items(lines) if lower_items is None else lower_items
    groups: list[list[Line]] = []
    for ln in lines:
        if groups and _continues(groups[-1][-1], ln, margin, right, lower):
            groups[-1].append(ln)
        else:
            groups.append([ln])
    return [(_join(g, keep_hyphens=True), g) for g in groups]


def _ingredient_like(text: str) -> bool:
    """An item that reads as an ingredient: short, not a sentence, and
    either starting with an amount or naming a food ("Salt", "Extra-virgin
    olive oil") rather than an action."""
    words = text.split()
    if STEP_NUMBER.match(text) or text.endswith(".") or re.search(r"[.!?] [A-Z]", text):
        return False
    if _ingredientish(text.split(",")[0]) or QUANTITY.match(text):
        return len(words) <= 40
    return len(words) <= 16 and not STEP_VERB.match(text)


def _meta(text: str, draft: Draft) -> bool:
    """Take servings and times from a line like "Serves 6" or "Prep time:
    about 1 hour"; True when the line is only that. A step can start with a
    time ("Bake 25 to 30 minutes, until set."): "Cook" and "Bake" count only
    as "Cook time" or "Bake:", and a line in lower case is part of a step."""
    if m := SERVINGS_ONLY.match(text):
        if draft.servings is None:
            draft.servings = float(m.group(1))
        return True
    if text[:1].islower() or (
        re.match(r"^\W*(?:cook|cooking|bake|baking)\b", text, re.I)
        and not re.match(r"^\W*(?:cook|cooking|bake|baking)\b\s*(?:time\b|:)", text, re.I)
    ):
        return False
    # Only a line that starts as one ("Serves", "Prep", "Cook time") gives
    # servings or times: "Add the pasta and cook 10 minutes" is a step, and
    # its 10 minutes aren't the recipe's.
    if not META.match(text) or len(text.split()) > 14:
        return False
    servings = next((float(m.group(1)) for p in SERVES if (m := p.search(text))), None)
    times = {kind: _minutes(m) for kind, p in TIMES.items() if (m := p.search(text))}
    # "Makes about 8 cups" is a yield line even without servings in it; a
    # line starting "Cook…" is only a time when it gives one.
    if servings is None and not times and not YIELD.match(text):
        return False
    if draft.servings is None:
        draft.servings = servings
    for kind, minutes in times.items():
        if getattr(draft, f"{kind}_minutes") is None:
            setattr(draft, f"{kind}_minutes", minutes)
    return True


def _run(every: list[Line], ln: Line) -> list[Line]:
    """The lines of a title that starts or includes `ln`: set about as large
    (0.8 times or more) and next to it on the page, whatever blocks
    Vision put them in: beside it on its row, or wrapped close below
    ("Brussels Sprouts / with Pickled / Carrots, …"), in short lines. A
    smaller subtitle under it ("HUNG YUEN GUY DING") isn't part of it, and a
    line Vision read twice over the others is left out. In reading order:
    rows top to bottom."""
    size = max(ln.height, 1.0)
    run = [ln]
    grown = True
    while grown and len(run) <= 6:
        grown = False
        for o in every:
            if o in run or o.height < 0.8 * size:
                continue
            # A title's next line: words, not an amount or a step.
            if (
                _ingredientish(o.text)
                or STEP_NUMBER.match(o.text)
                or len(o.text.split()) > 8
                or _nutrition(o.text)
                # An ornament Vision read as a letter or two ("#T").
                or sum(ch.isalnum() for ch in o.text) < 3
            ):
                continue
            for r in run:
                # Rows by their middles: a tilted photo's boxes overlap.
                drop = _middle(o) - _middle(r)
                same_row = abs(drop) < 0.5 * size
                overlap = min(o.right, r.right) - max(o.left, r.left)
                if same_row and overlap > 0:
                    break  # read twice: skip it
                beside = same_row and -size < max(o.left - r.right, r.left - o.right) < 3 * size
                # Wrapped below it (a title doesn't start above its first line).
                stacked = overlap > 0 and 0.6 * size < drop < 2.3 * size
                if beside or stacked:
                    if not any(
                        abs(_middle(q) - _middle(o)) < 0.5 * size
                        and q.left < o.right
                        and o.left < q.right
                        for q in run
                    ):
                        run.append(o)
                        grown = True
                    break
    rows: list[list[Line]] = []
    for r in sorted(run, key=_middle):
        if rows and abs(_middle(r) - _middle(rows[-1][0])) < 0.5 * size:
            rows[-1].append(r)
        else:
            rows.append([r])
    return [r for row in rows for r in sorted(row, key=lambda r: r.left)]


def _middle(ln: Line) -> float:
    """How far down the page a line's middle is."""
    return (ln.top + ln.bottom) / 2


@dataclass
class _Candidate:
    """A line that could be a recipe's name, with the lines it runs over, how
    much it stands out from the text near it, and whether a list of
    ingredients follows it (as a recipe's name has)."""

    line: Line
    run: list[Line]
    score: float
    # The paragraph where its list of ingredients is, or -1.
    list_at: int

    @property
    def listed(self) -> bool:
        """Whether a list of ingredients follows it."""
        return self.list_at >= 0


def _could_be_title(text: str) -> bool:
    """A line that could name a recipe: short, starting with a capital or a
    number, and not an amount, a step, a sentence, a time, a heading like
    "Ingredients", or a nutrition panel's label."""
    # "1378.—RABBIT, WHITE STEW OF.": a recipe's number in the book, not a step.
    numbered = re.match(r"^\s*\d{3,4}\s*[.)]", text) or (
        STEP_NUMBER.match(text) and STEP_NUMBER.sub("", text).isupper()
    )
    # "1-2-3 Peach Cobbler", "Three Bean Salad": a name after a number, in
    # Title Case, with no unit; not "2 Eggs" or "1 Cup Buttermilk".
    after = QUANTITY.sub("", text, count=1).strip()
    named = re.match(r"^\d+(?:-\d+)+\s", text) is not None or (
        len(after.split()) >= 2 and _title_cased(after) and not UNIT_FIRST.match(after)
    )
    return not (
        (_ingredientish(text) and not named)
        or (STEP_NUMBER.match(text) and not numbered)
        or not re.match(r"[A-Z0-9]", text)
        or META.match(text)
        or INGREDIENTS_HEAD.match(text)
        or STEPS_HEAD.match(text)
        or _run_in(text)
        or _nutrition(text)
        or not re.search(r"[A-Za-z]{2}", text)
        or len(text.split()) > 12
        or (text.endswith((".", "?", "!")) and len(text.split()) > 5)
        # An amount inside ("Turnip } ½ cup each"): a line of a list.
        or re.search(r"[½⅓⅔¼¾⅛]|\d\s*(?:cups?|tablespoons?|teaspoons?|lbs?|oz)\b", text, re.I)
    )


def _list_follows(paragraphs: list[list[Line]], at: int, size: float, below: float) -> int:
    """Where a list of ingredients follows paragraphs[at] in reading order
    (its paragraph's index, or -1): after a short introduction (two
    paragraphs at most) and smaller lines such as a subtitle, but before any
    other line set as large (another title, or the next recipe's). Lines
    beside the title, above `below` (a byline), don't count."""
    prose = 0
    for k in range(at + 1, min(at + 6, len(paragraphs))):
        para = paragraphs[k]
        if all(_middle(ln) < below for ln in para):
            continue
        text = _join(para)
        if INGREDIENTS_HEAD.match(text) or _run_in(text):
            return k
        # Another title: as large, and could be one (in an old book the
        # text is set as large as the titles).
        big = any(
            ln.height >= 0.9 * size and len(ln.text.split()) <= 8 and _could_be_title(ln.text)
            for ln in para
        )
        if (
            len(para) == 1
            and _ingredientish(text)
            and not big
            and re.match(r"^\W*[\d½⅓⅔¼¾⅛]", text)
        ):
            return k  # a list Vision split into a paragraph per item
        if len(para) >= 2 and _is_list(_items(para)):
            return k
        if len(para) == 1 and not big and len(text.split()) <= 6:
            continue  # a subtitle, a section's name
        if not re.search(r"[A-Za-z]{2}", text):
            continue  # a title in another script
        if big:
            return -1
        prose += 1
        if prose > 2:
            return -1
    return -1


def _candidates(blocks: list[Block]) -> list[_Candidate]:
    """Every line on a page that could be a recipe's name, in reading order.
    It's scored by its size against the text near it (a photo taken at an
    angle makes the near edge bigger, so size alone misleads). Page furniture
    ("SOUPS 117") isn't one."""
    every = [ln for b in blocks for p in b.paragraphs for ln in p]
    page_height = max((b.page_height for b in blocks), default=0.0) or max(
        (ln.bottom for ln in every), default=1.0
    )
    paragraphs = [p for b in blocks for p in b.paragraphs]
    owner = {id(ln): i for i, p in enumerate(paragraphs) for ln in p}
    out: list[_Candidate] = []
    seen: set[int] = set()
    taken: list[Line] = []  # lines in the candidates so far
    for b in blocks:
        for para in b.paragraphs:
            for i, ln in enumerate(para):
                # A title starts its paragraph, or stands apart from the line
                # above it: not a line in a list ("Few grains cayenne").
                apart = i == 0 or ln.top - para[i - 1].bottom > 0.8 * max(ln.height, 1.0)
                # Words Vision read twice, over a title's own ("STEW OF.").
                twice = any(
                    abs(_middle(t) - _middle(ln)) < 0.5 * max(t.height, 1.0)
                    and t.left < ln.right
                    and ln.left < t.right
                    for t in taken
                )
                if (
                    id(ln) in seen
                    or twice
                    or not apart
                    or not _could_be_title(ln.text)
                    or _furniture_line(ln, b, every)
                ):
                    continue
                cand = _candidate(ln, every, paragraphs, owner, page_height)
                if cand:
                    seen.update(id(r) for r in cand.run)
                    taken.extend(cand.run)
                    out.append(cand)
    return out


def _candidate(
    ln: Line,
    every: list[Line],
    paragraphs: list[list[Line]],
    owner: dict[int, int],
    page_height: float,
) -> _Candidate | None:
    """A title candidate starting at `ln`, unless its run is too long."""
    run = _run(every, ln)
    joined = _join(run)
    if len(run) > 6 or len(joined.split()) > 20:
        return None
    # Sentences, outside brackets ("(Fr. Ragoût de Lapin.)" is a name): an
    # introduction, not a title.
    bare = re.sub(r"\([^)]*\)?", "", joined)
    if re.search(r"[.!?]\s+[A-Z]", bare) and len(bare.split()) > 6:
        return None
    near = sorted(
        o.height for o in every if o not in run and abs(o.top - ln.top) < 0.15 * page_height
    )
    around = near[len(near) // 2] if near else ln.height
    last = max(owner[id(r)] for r in run)
    score = max(r.height for r in run) / max(around, 1.0)
    # A title has its row to itself: text beside it ("Turnip cubes" in a
    # list's second column) is a sign it's part of something else.
    first = run[0]
    if any(
        o not in run
        and o.top < first.bottom
        and first.top < o.bottom
        # A list's line or prose; not a page number or a byline ("B. Tate").
        and (QUANTITY.match(o.text) or len(o.text.split()) > 4)
        # Not words Vision read twice, over the title's own.
        and not any(o.left < r.right and r.left < o.right for r in run)
        for o in every
    ):
        score *= 0.6
    # Set in capitals, or the first text on the page: a typed card's title
    # is no larger than its text ("POUND CAKE").
    words = re.findall(r"[A-Za-z]{2,}", _join(run))
    if words and all(w.isupper() for w in words):
        score *= 1.15
    if not any(_middle(o) < first.top for o in every if o not in run):
        score *= 1.1
    # The first line of a paragraph of prose, not a title: the paragraph
    # carries on in lines as large.
    para = paragraphs[owner[id(ln)]]
    if any(o not in run and o.height >= 0.8 * ln.height for o in para):
        return None
    return _Candidate(
        line=run[0],
        run=run,
        score=score,
        list_at=_list_follows(paragraphs, last, ln.height, max(r.bottom for r in run)),
    )


def _title_text(run: list[Line]) -> str:
    """A title's lines as its text: without a number in front ("1378.—"), a
    label before a colon ("Chunky: Tuscan Bean Soup"), or capitals throughout
    ("ALMOND CHICKEN" is "Almond Chicken")."""
    text = _join(run).rstrip(":")
    text = re.sub(r"^\d{1,4}\s*(?:[.)]\s*[-–—]*|[–—]+)\s*(?=\D)", "", text)
    # Its name in French after it: "(Fr.—Lapin en Blanquette.)".
    text = re.sub(r"\s*\((?:Fr|Ger|Ital?|Sp)\b.*$", "", text).rstrip(" .")
    if (m := re.match(r"^[\w'’-]+(?: [\w'’-]+)?: (.+)$", text)) and len(m.group(1).split()) >= 2:
        text = m.group(1)
    if text.isupper():
        small = {
            "a",
            "an",
            "and",
            "as",
            "at",
            "de",
            "for",
            "in",
            "of",
            "on",
            "or",
            "the",
            "to",
            "with",
        }
        words = text.lower().split(" ")
        text = " ".join(
            w if i and w in small else w[:1].upper() + w[1:] for i, w in enumerate(words)
        )
    return text


def _named(cands: list[_Candidate]) -> list[_Candidate]:
    """Candidates without those that only head another title: of the lines
    a list follows, the last before it that stands out about as much as any
    ("Pedernales River Chili", not the "LBJ Ranch" logo above it; "Almond
    Chicken", not the smaller "Hung Yuen Guy Ding" under it). On one row,
    the first ("POUND CAKE", not the byline "B. Tate" beside it)."""
    out = [c for c in cands if not c.listed]
    for at in {c.list_at for c in cands if c.listed}:
        group = [c for c in cands if c.list_at == at]
        best = max(c.score for c in group)
        strong = [c for c in group if c.score >= 0.7 * best]
        low = max(_middle(c.line) for c in strong)
        row = [c for c in strong if abs(_middle(c.line) - low) < 0.5 * max(c.line.height, 1.0)]
        out.append(min(row, key=lambda c: c.line.left))
    order = {id(c): i for i, c in enumerate(cands)}
    return sorted(out, key=lambda c: order[id(c)])


def _title(pages: list[list[Block]]) -> tuple[str, Line | None, list[Line], set[int]]:
    """The recipe's name, from the first page: of the lines a list of
    ingredients follows, the first that stands out about as much as the one
    that stands out most (a page of several recipes gives the first whole
    one; text above it is the recipe before). With no list found, the line
    that stands out most. Also the lines (ids) naming the other recipes on
    the pages, where this one ends."""
    found = [_named(_candidates(page)) for page in pages]
    first = found[0] if found else []
    listed = [c for c in first if c.listed]
    if listed:
        best = max(c.score for c in listed)
        pick = next(c for c in listed if c.score >= 0.8 * best)
    elif first:
        pick = max(first, key=lambda c: c.score)
    else:
        return "", None, [], set()
    others = {
        id(ln)
        for cands in found
        for c in cands
        if c is not pick and c.listed and c.score >= 0.8 * pick.score
        for ln in c.run
    }
    return _title_text(pick.run), pick.line, pick.run, others


# "Ingredients.—1 rabbit, …", "Ingredients: 2 cups flour, …": a list set as a
# paragraph. "Method.—Cut up the rabbit…" starts the steps; "Time.—From 1 to
# 2 hours." and the like are notes.
# The dash after the label may be lost ("Ingredients. 1 young rabbit").
_LABEL_END = r"\s*(?:[.:,]\s*[-–—]*|[-–—]+)\s*(?=\S)"
RUN_IN = re.compile(r"^\W*ingredients?" + _LABEL_END, re.I)
STEPS_RUN_IN = re.compile(
    r"^\W*(?:method|mode|directions?|instructions?|preparation)" + _LABEL_END, re.I
)
NOTE_RUN_IN = re.compile(r"^\W*(?:time|average cost|seasonable|note)" + _LABEL_END, re.I)
# What an item can be without an amount, in a run-in list ("…, salt and pepper").
SEASONING = re.compile(
    r"^(?:salt|pepper|salt and pepper|pepper and salt|seasoning|(?:nonstick )?cooking spray)"
    r"(?: to taste| as needed)?\.?$",
    re.I,
)
# A web page's buttons and labels around a recipe card, in a screenshot:
# "Print", "Pin", "4.8 from 212 votes", "Jump to Recipe", "1x 2x 3x".
WEB_CHROME = re.compile(
    r"^\W*(?:print(?: recipe)?|pin(?: recipe)?|save|share|rate(?: this recipe)?|jump to recipe|"
    r"advertisement|cook mode|(?:1x\s*)?2x\s*3x.*|us\s*[-·|]?\s*metric|"
    r"\d(?:\.\d)?\s*(?:from|stars?)\s*\d+\s*(?:votes?|ratings?|reviews?)|\(?\d+ reviews?\)?|"
    r"(?:course|cuisine|keyword|author|equipment)\b.{0,40})\W*$",
    re.I,
)
# A time or servings label without its value ("Prep Time" over "20 mins").
META_LABEL = re.compile(
    r"^\W*(?:prep(?:aration)?|cook(?:ing)?|bake|total|active|inactive)\s+time\W*$"
    r"|^\W*(?:servings|serves|yield|makes)\W*$",
    re.I,
)
VALUE = re.compile(r"^\W*\d+(?:\.\d+)?\s*(?:(?:hours?|hrs?|h|minutes?|mins?|m)\b.*)?$", re.I)


def _pair_labels(lines: list[Line]) -> None:
    """Join a time or servings label to its value set below or beside it
    ("Prep Time" / "20 mins" is "Prep Time 20 mins"); the value line is
    emptied, to be left out."""
    for label in lines:
        if not META_LABEL.match(label.text):
            continue
        size = max(label.height, 1.0)
        for v in lines:
            below = (
                v.left < label.right
                and label.left < v.right
                and 0 <= v.top - label.bottom < 1.5 * size
            )
            beside = (
                abs(_middle(v) - _middle(label)) < 0.5 * size
                and 0 <= v.left - label.right < 4 * size
            )
            if v is not label and (below or beside) and VALUE.match(v.text):
                label.text = f"{label.text.rstrip(':')} {v.text}"
                v.text = ""
                break


def _run_in(text: str) -> int:
    """Where a run-in list of ingredients starts after its label, or 0."""
    m = RUN_IN.match(text)
    return m.end() if m else 0


def _split_run_in(text: str) -> list[str]:
    """A run-in list split into items, at commas and semicolons before an
    amount ("1 young rabbit, ¾ of a pint of white stock") or a seasoning;
    other commas are inside an item ("carrot, onion and turnip"). A section
    in it ("For the garnish: 2 …") is a heading of its own. An old-style
    numeral one that Vision read as a letter ("I oz. of butter") is a 1."""
    text = re.sub(r"\.\s*$", "", text.strip())
    parts = re.split(r"(?:[.;]\s+|:\s*)(?=for (?:the )?[^,:]{1,30}:)", text, flags=re.I)
    items: list[str] = []
    for part in parts:
        head = re.match(r"^(for (?:the )?[^,:]{1,30}):\s*", part, re.I)
        if head:
            items.append(head.group(1) + ":")
            part = part[head.end() :]
        chunks = [c.strip() for c in re.split(r"[,;]\s+", part) if c.strip()]
        start = len(items)
        for chunk in chunks:
            chunk = re.sub(r"^[Il](?=\s+(?:[a-z]|oz|lb|pint|qt))", "1", chunk)
            chunk = re.sub(r"^(?:and|or)\s+", "", chunk) if not items[start:] else chunk
            if items[start:] and not (QUANTITY.match(chunk) or SEASONING.match(chunk)):
                items[-1] += ", " + chunk
            else:
                items.append(chunk)
    return [re.sub(r"\.$", "", i).strip() for i in items if i.strip()]


def recipe_from_pages(pages: list[list[Block]]) -> Draft:
    """Sort a recipe's pages into a draft for the form. On the first page the
    recipe starts at its title (text above it is the recipe before), and it
    ends where the next recipe's title is, once its steps have started.
    Prose before the ingredients is the introduction; prose after them is
    the steps, until a heading such as "Serving ideas" starts the notes. A
    nutrition panel is left out, but for its servings."""
    draft = Draft()
    ordered: list[list[Block]] = []
    for page in pages:
        ordered.append(reading_order(_clean(page)))
    if not any(ordered):
        return draft
    draft.title, title_line, title_lines, other_titles = _title(ordered)
    if title_line:
        ordered[0] = [b for b in ordered[0] if b.bottom >= title_line.top]
        # In the title's own block, what's above the title is the recipe before.
        for b in ordered[0]:
            if any(title_line in p for p in b.paragraphs):
                b.paragraphs = [
                    [ln for ln in p if ln.bottom > title_line.top or ln in title_lines]
                    for p in b.paragraphs
                ]
                b.paragraphs = [p for p in b.paragraphs if p]

    mode = "start"  # then "ingredients", "steps", and "notes"
    section: str | None = None  # a heading waiting for its list
    last_item: list[Line] | None = None  # the lines of the last ingredient
    step_lines: list[Line] = []  # the last line of each step so far
    done = False  # reached the next recipe
    headed = False  # passed an "Ingredients" heading
    for blocks in ordered:
        if done:
            break
        last_item = None  # an item doesn't carry on onto the next page
        page_lines = [ln for b in blocks for p in b.paragraphs for ln in p]
        panel = _panel(page_lines)
        _pair_labels(page_lines)
        # Whether this book starts ingredient lines in lower case: its style,
        # so judged across the page's lists (prose has lower-case lines too).
        lower_items = any(
            _lower_items(p) for b in blocks for p in b.paragraphs if _mostly_amounts(p)
        )
        for b in blocks:
            if done:
                break
            for para in b.paragraphs:
                if done:
                    break
                lines = []
                for ln in para:
                    if id(ln) in other_titles and (draft.instructions or mode == "notes"):
                        done = True  # the next recipe starts here
                        break
                    if ln in title_lines:
                        continue
                    # Off a panel, only a label with its amount ("Fat 3 g"):
                    # a bare "sugar" is more likely a wrapped ingredient.
                    if id(ln) in panel or (_nutrition(ln.text) and re.search(r"\d", ln.text)):
                        # A nutrition panel; its servings line counts first.
                        _meta(ln.text, draft)
                        continue
                    if not ln.text or WEB_CHROME.match(ln.text):
                        continue  # a value joined to its label, or a page's button
                    # Furniture first: a footer's numbers aren't the recipe's.
                    if _furniture_line(ln, b, page_lines):
                        if re.search(r"[A-Za-z]{2}", ln.text):
                            draft.skipped.append(ln.text)  # to see, in "Left out"
                        continue
                    if not _meta(ln.text, draft):
                        lines.append(ln)
                if not lines:
                    continue
                text = _join(lines)
                if run_in := _run_in(text):
                    # "Ingredients.—1 rabbit, 4 ozs. of bacon, …": a list in a
                    # paragraph, as old English books set them.
                    mode, last_item, section = "ingredients", None, None
                    for item in _split_run_in(text[run_in:]):
                        _add_ingredient(draft, item, min(ln.confidence for ln in lines))
                    continue
                if m := STEPS_RUN_IN.match(text):
                    # "Method.—Cut up the rabbit…"
                    mode, last_item = "steps", None
                    text = text[m.end() :]
                    lines = [Line(text, confidence=min(ln.confidence for ln in lines))]
                elif NOTE_RUN_IN.match(text):
                    # "Time.—From 1 to 2 hours. Average Cost, … Sufficient for
                    # 3 or 4 persons.": notes, with the servings taken.
                    for part in re.split(r"(?<=\.)\s+", text):
                        if m := re.search(r"\bsufficient for (\d+)", part, re.I):
                            draft.servings = draft.servings or float(m.group(1))
                    draft.skipped.append(text)
                    continue
                if INGREDIENTS_HEAD.match(text):
                    if not headed and not draft.instructions:
                        # What looked like a list before "Ingredients" wasn't
                        # one (a card's header: "Course Main").
                        draft.skipped += draft.ingredients
                        draft.ingredients, draft.unsure = [], []
                    headed = True
                    mode, last_item = "ingredients", None
                    continue
                if STEPS_HEAD.match(text):
                    mode, last_item = "steps", None
                    continue
                if (
                    len(lines) == 1
                    and mode == "start"
                    and title_line
                    and not _ingredientish(text)
                    and _subtitle(lines[0], title_lines)
                ):
                    draft.skipped.append(text)  # "HUNG YUEN GUY DING", "A favorite recipe of"
                    continue
                if len(lines) == 1 and _is_heading(text) and not _ingredientish(text):
                    last_item = None
                    if mode == "steps" and not SUBSTEP.match(text):
                        mode = "notes"  # "Serving ideas", "More ways"
                    if mode == "notes":
                        draft.skipped.append(text)
                    else:
                        # "FILLING", "For the topping:": a section, if a list
                        # follows (among the steps, it may head steps instead).
                        section = text
                    continue

                if (
                    last_item
                    and (
                        (
                            _right_below(last_item[-1], lines[0])
                            and _continues(
                                last_item[-1],
                                lines[0],
                                min(ln.left for ln in last_item),
                                lower_items=lower_items,
                            )
                        )
                        or (len(lines) == 1 and _beside(last_item[-1], lines[0]))
                    )
                    and not QUANTITY.match(lines[0].text)
                    and not STEP_NUMBER.match(lines[0].text)
                    and _ingredient_like(_join(last_item + lines))
                ):
                    # The last ingredient carries on here: Vision put its
                    # wrapped lines in a paragraph of their own.
                    gone = draft.ingredients.pop()
                    if draft.unsure and draft.unsure[-1] == gone:
                        draft.unsure.pop()
                    lines = last_item + lines
                    text = _join(lines)
                elif (
                    last_item is None
                    and mode == "steps"
                    and draft.instructions
                    and text[:1].islower()
                    and not draft.instructions[-1].endswith((".", "!"))
                ):
                    # A step Vision split in two: it carries on mid-sentence.
                    draft.instructions[-1] = _join([Line(draft.instructions[-1]), Line(text)])
                    continue
                items = _items(lines, b.right, lower_items)
                if mode != "notes" and _is_list(items):
                    if mode == "start":
                        mode = "ingredients"
                    if section:
                        _add_ingredient(draft, section, 1.0)
                        section = None
                    for item, item_lines in items:
                        _add_ingredient(
                            draft,
                            item,
                            min(ln.confidence for ln in item_lines),
                            unsure=not QUANTITY.match(item) and not _is_heading(item),
                        )
                    last_item = items[-1][1]
                    continue
                last_item = None
                if mode == "notes" or (mode == "start" and not STEP_NUMBER.match(text)):
                    draft.skipped.append(text)  # the introduction, or notes
                    continue
                mode = "steps"
                section = None
                step = STEP_NUMBER.sub("", text).strip()
                draft.instructions.append(step)
                if any(ln.confidence < UNSURE_BELOW for ln in lines) or _set_apart(
                    lines[0], step_lines
                ):
                    draft.unsure.append(step)
                step_lines.append(lines[-1])
    return draft


def _subtitle(ln: Line, title: list[Line]) -> bool:
    """A smaller line centred under the title, close below it: a subtitle
    or another name for the dish, not a section's heading (which lines up
    with its list)."""
    left, right = min(t.left for t in title), max(t.right for t in title)
    size = max(t.height for t in title)
    centre, own = (left + right) / 2, (ln.left + ln.right) / 2
    return (
        ln.height < 0.9 * size
        and 0 <= ln.top - max(t.bottom for t in title) < 4 * size
        and abs(own - centre) < 0.05 * max(right - left, 1.0) + size
        # Not lined up with the title's left edge, as a heading under a
        # left-set title would be.
        and abs(ln.left - left) > 0.5 * size
    )


def _beside(prev: Line, ln: Line) -> bool:
    """Whether a line carries on another from just to its right, on the same
    row: a handwritten card's "3 eggs" ... "separated", which Vision reads
    as two blocks. Only a lower-case word or a dash; a line in a second
    column of the list starts an item of its own."""
    size = max(prev.height, ln.height, 1.0)
    return (
        abs(_middle(prev) - _middle(ln)) < 0.5 * size
        and 0 <= ln.left - prev.right < 4 * size
        and bool(re.match(r"^(?:[-–—]\s*)?[a-z]", ln.text))
    )


def _right_below(prev: Line, ln: Line) -> bool:
    """Whether a line sits in the same column as another and straight under
    it: where an item's wrapped line can be (not in the next column)."""
    overlap = ln.left < prev.right and prev.left < ln.right
    return overlap and -0.5 * ln.height <= ln.top - prev.bottom < 1.5 * max(ln.height, 1.0)


def _set_apart(first: Line, step_lines: list[Line]) -> bool:
    """Whether a step starts well below the step before it in the same
    column: likely a tip in a box ("At the market…"), not a step. It's kept,
    to check."""
    if not step_lines:
        return False
    prev = step_lines[-1]
    same_column = first.left < prev.right and prev.left < first.right
    return same_column and first.top - prev.bottom > 3 * max(first.height, 1.0)


def _is_list(items: list[tuple[str, list[Line]]]) -> bool:
    """A paragraph whose items read as ingredients: most of them do, and
    none without an amount reads as an action ("Stir until smooth")."""
    kept = [(t, lines) for t, lines in items if not _is_heading(t)]
    if not kept:
        return False
    texts = [t for t, _ in kept]
    # A bulleted item that isn't a sentence reads as an ingredient too.
    like = sum(
        _ingredient_like(t) or (lines[0].bullet and len(t.split()) <= 25 and not t.endswith("."))
        for t, lines in kept
    )
    if any(STEP_VERB.match(t) and not QUANTITY.match(t) for t in texts):
        return False
    return like * 2 > len(texts)


def _add_ingredient(draft: Draft, text: str, confidence: float, unsure: bool = False) -> None:
    """Add an ingredient (a heading as a section, "FILLING" as "Filling:"),
    noting it to check when it was read poorly or placed by guess."""
    text = re.sub(r"^\s*[-–•*▢☐□»]\s*", "", text).strip()
    if not text:
        return
    if _is_heading(text) and not _ingredientish(text):
        name = text.rstrip(":").strip()
        draft.ingredients.append(f"{name.capitalize() if name.isupper() else name}:")
        return
    draft.ingredients.append(text)
    if unsure or confidence < UNSURE_BELOW or UNIT_FIRST.match(text):
        draft.unsure.append(text)
