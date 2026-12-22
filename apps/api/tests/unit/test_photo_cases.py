"""The photo reader on real pages (TYL-194): Vision's answers for public-domain
and openly licensed recipe pages, kept in tests/photo_cases/ by
scripts/photo_cases.py. Each case must read at least as well as its "floor",
the score it had when the reader last improved, so a change that helps one
layout can't quietly break another."""

import json
from pathlib import Path
from typing import Any

import pytest

from app.recipes.photos import blocks_of, recipe_from_pages
from scripts.photo_cases import score_case, trim

CASES = sorted((Path(__file__).resolve().parents[1] / "photo_cases").glob("*.json"))


def load(path: Path) -> dict[str, Any]:
    return dict(json.loads(path.read_text()))


def test_there_are_cases_of_each_kind() -> None:
    names = {p.stem.split("-")[0] for p in CASES}
    assert {"nhlbi", "photo", "card", "farmer", "beeton"} <= names


@pytest.mark.parametrize("path", CASES, ids=[p.stem for p in CASES])
def test_case_reads_at_least_as_well_as_before(path: Path) -> None:
    case = load(path)
    assert case["rights"], "every case says why it may be kept"
    score, notes = score_case(case)
    assert score >= case["floor"], "\n".join(notes)


def test_a_modern_page_reads_exactly() -> None:
    # Classic Macaroni and Cheese, NHLBI: bullets, a picture beside the list,
    # a nutrition panel, and the book's name in the footer.
    case = load(next(p for p in CASES if p.stem == "nhlbi-homecooking-p16"))
    draft = recipe_from_pages([blocks_of(p) for p in case["pages"]])
    assert draft.title == "Classic Macaroni and Cheese"
    assert draft.servings == 8
    assert draft.ingredients[0] == "2 cups macaroni"
    assert "nonstick cooking spray, as needed" in draft.ingredients
    assert not any("Calories" in s or "Healthy Home" in s for s in draft.ingredients)
    assert draft.instructions[0].startswith("Cook macaroni according to directions")
    assert draft.instructions[-1].startswith("Bake for 25 minutes")


def test_a_page_of_several_recipes_gives_the_first_whole_one() -> None:
    # Ox-tail Soup, then Scotch Soup, below the end of the recipe before.
    case = load(next(p for p in CASES if p.stem == "farmer-1913-oxtail"))
    draft = recipe_from_pages([blocks_of(p) for p in case["pages"]])
    assert draft.title == "Ox-tail Soup"
    assert draft.ingredients[0] == "1 small ox-tail"
    assert not any("mutton" in i for i in draft.ingredients)
    assert len(draft.instructions) == 1
    assert draft.instructions[0].startswith("Cut ox-tail in small pieces")


def test_a_run_in_list_of_ingredients_is_split() -> None:
    # Mrs Beeton: "Ingredients.—1 young rabbit, ¾ of a pint of white stock, …"
    case = load(next(p for p in CASES if p.stem == "beeton-1906-rabbit"))
    draft = recipe_from_pages([blocks_of(p) for p in case["pages"]])
    assert draft.title == "Rabbit, White Stew of"
    assert "1 oz. of butter" in draft.ingredients
    assert "For the garnish:" in draft.ingredients
    assert draft.ingredients[-1].endswith("finely-shredded carrot, onion and turnip")
    assert draft.servings == 3
    assert draft.instructions[0].startswith("Wash and joint the rabbit")


def test_trim_keeps_bullets_apart_and_the_least_sure_letter() -> None:
    word = {
        "boundingBox": {"vertices": [{"x": 0, "y": 0}, {"x": 9, "y": 0}]},
        "confidence": 0.2,
        "symbols": [
            {"text": "■", "confidence": 0.1},
            {"text": "2", "confidence": 0.95},
            {"text": "x", "confidence": 0.9, "property": {"detectedBreak": {"type": "SPACE"}}},
        ],
    }
    page = {"width": 10, "height": 10, "blocks": [{"paragraphs": [{"words": [word]}]}]}
    out = trim({"pages": [page]})["pages"][0]["blocks"][0]["paragraphs"][0]["words"][0]
    assert out["symbols"] == [
        {"text": "■", "confidence": 0.1},
        {"text": "2x", "confidence": 0.9, "property": {"detectedBreak": {"type": "SPACE"}}},
    ]
