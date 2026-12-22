"""Load the public-domain recipes read from photo-reader test pages (TYL-194).

    .venv/bin/python scripts/import_photo_recipes.py             # load
    .venv/bin/python scripts/import_photo_recipes.py --dry-run   # check and report

The recipes live in data/photo_recipes.json, checked line by line against
their pages: old cookbooks scanned by the Internet Archive (US, before 1929)
and NHLBI's own PDF cookbooks (federal works). Both are public domain, so
steps are stored and each recipe's summary names its book
(docs/policies/recipe-sources.md).

Their sources must already be public domain in the database (migrations
20261118000000_nhlbi_source and 20261222000000_public_domain_cookbooks):
import_recipe() would otherwise file them under a new link-only source and
drop the steps, so the load stops first. Recipes go through the catalog's
exclusion rules, then import_recipes() and publish_licensed_recipes() as for
Wikibooks. Loading again updates them in place. Uses the service role from .env.
"""

import argparse
import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import httpx2 as httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import settings  # noqa: E402
from app.recipes.curation import excluded  # noqa: E402
from app.recipes.extract import Ingredient, RecipeDraft  # noqa: E402
from scripts.import_wikibooks import load  # noqa: E402

DATA = Path(__file__).resolve().parents[1] / "data" / "photo_recipes.json"
COURSES = {
    "sauce",
    "drink",
    "dessert",
    "breakfast",
    "soup",
    "salad",
    "side",
    "main",
    "snack",
    "bread",
}
FIELDS = {
    "domain",
    "source_url",
    "title",
    "summary",
    "courses",
    "cuisines",
    "servings",
    "total_minutes",
    "ingredients",
    "instructions",
}


def drafts(data: dict[str, Any]) -> list[RecipeDraft]:
    """The data file's recipes as drafts. An ingredient is a line, or
    [section, line]. Stops on anything malformed rather than load it."""
    out: list[RecipeDraft] = []
    for r in data["recipes"]:
        if unknown := set(r) - FIELDS:
            sys.exit(f"{r.get('title')}: unknown fields {sorted(unknown)}")
        if r["domain"] not in data["sources"]:
            sys.exit(f"{r['title']}: no source for {r['domain']}")
        if bad := set(r.get("courses", [])) - COURSES:
            sys.exit(f"{r['title']}: unknown courses {sorted(bad)}")
        if not r["ingredients"] or not r["instructions"]:
            sys.exit(f"{r['title']}: needs ingredients and steps")
        ingredients = [
            Ingredient(n, *reversed(i)) if isinstance(i, list) else Ingredient(n, i)
            for n, i in enumerate(r["ingredients"])
        ]
        out.append(
            RecipeDraft(
                source_url=r["source_url"],
                domain=r["domain"],
                site_name=data["sources"][r["domain"]]["name"],
                title=r["title"],
                servings=r.get("servings"),
                total_minutes=r.get("total_minutes"),
                summary=r["summary"],
                instructions=r["instructions"],
                cuisines=r.get("cuisines", []),
                ingredients=ingredients,
                courses=r.get("courses", []),
            )
        )
    if len({d.source_url for d in out}) != len(out):
        sys.exit("two recipes share a source_url")
    return out


async def check_sources(domains: set[str]) -> None:
    """Stop unless every source is already public domain in the database."""
    key = settings.supabase_service_role_key
    async with httpx.AsyncClient(
        timeout=60.0, headers={"apikey": key, "Authorization": f"Bearer {key}"}
    ) as client:
        resp = await client.get(
            f"{settings.supabase_url}/rest/v1/recipe_sources",
            params={
                "select": "domain,content_rights",
                "domain": f"in.({','.join(sorted(domains))})",
            },
        )
        resp.raise_for_status()
    rights = {row["domain"]: row["content_rights"] for row in resp.json()}
    missing = [d for d in sorted(domains) if rights.get(d) != "public_domain"]
    if missing:
        sys.exit(
            f"Not public domain in the database yet: {', '.join(missing)}. "
            "Apply the source migrations first."
        )


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dry-run", action="store_true", help="check and report; save nothing")
    args = ap.parse_args()

    every = drafts(json.loads(DATA.read_text(encoding="utf-8")))
    keep = []
    for d in every:
        if reason := excluded(d):
            print(f"left out: {d.title} ({reason})", file=sys.stderr)
        else:
            keep.append(d)
    for d in keep:
        rows = len(d.payload(None)["ingredients"])
        print(f"{d.domain}: {d.title} ({rows} ingredients, {len(d.instructions or [])} steps)")
    if args.dry_run:
        return
    if not settings.supabase_url or not settings.supabase_service_role_key:
        sys.exit("Supabase isn't configured (.env)")
    domains = {d.domain for d in keep}
    asyncio.run(check_sources(domains))
    for domain in sorted(domains):
        mine = [d for d in keep if d.domain == domain]
        published = asyncio.run(load(mine, batch=20, concurrency=1, domain=domain))
        print(f"{domain}: {published} recipes published", file=sys.stderr)


if __name__ == "__main__":
    main()
