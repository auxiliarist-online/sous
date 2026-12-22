import json
from typing import Any

import pytest

from app.recipes.curation import excluded
from scripts.import_photo_recipes import DATA, drafts


def _data() -> dict[str, Any]:
    data: dict[str, Any] = json.loads(DATA.read_text(encoding="utf-8"))
    return data


def test_every_recipe_in_the_data_file_loads_with_its_steps() -> None:
    every = drafts(_data())
    assert len(every) >= 10
    assert {d.domain for d in every} == {"archive.org", "nhlbi.nih.gov"}
    for d in every:
        assert d.instructions and d.ingredients and d.summary
        assert not excluded(d)
        assert d.source_url.startswith("https://")


def test_sections_are_kept_and_quantities_parse() -> None:
    by_title = {d.title: d for d in drafts(_data())}
    casserole = by_title["Puerto Rican Yellow Plantain and Meat Casserole"]
    assert casserole.ingredients[0].section == "Meat Filling Layer"
    assert casserole.ingredients[-1].section == "Other Layers"
    rows = by_title["Maple Rice Pudding"].payload(None)["ingredients"]
    assert [r["raw_text"] for r in rows][3:5] == ["⅛ teaspoon salt", "⅓ cup maple syrup"]


def test_malformed_recipes_stop_the_load() -> None:
    data = _data()
    data["recipes"][0]["courses"] = ["entree"]
    with pytest.raises(SystemExit):
        drafts(data)
    data = _data()
    data["recipes"][1]["source_url"] = data["recipes"][0]["source_url"]
    with pytest.raises(SystemExit):
        drafts(data)
