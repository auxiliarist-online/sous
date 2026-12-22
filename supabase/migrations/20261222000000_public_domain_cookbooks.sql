-- Public-domain cookbooks read from Internet Archive scans (TYL-194): US
-- books published before 1929 (Farmer 1913, Chan 1917, Goudiss 1918, Good
-- Housekeeping 1920) and Mrs Beeton (1906; author died 1865). The photo
-- reader's test pages; scripts/import_photo_recipes.py loads the recipes,
-- checked by hand against each page. Steps are stored and shown, crediting
-- the book in each recipe's summary.
--
-- Rights are per domain, so this covers every archive.org URL, though only
-- these old books are public domain. That's safe as things stand: nothing is
-- crawled from archive.org, a user's own import stays private (publishing
-- takes added_by is null), and its book reader pages carry no recipe markup
-- for the URL importer to read steps from. A source for in-copyright books
-- there would need rights per recipe instead.
insert into public.recipe_sources (
  name, domain, homepage_url, content_rights, crawl_enabled,
  license_name, license_url, attribution, crawl_notes
)
values (
  'Public-domain cookbooks (Internet Archive)',
  'archive.org',
  'https://archive.org/details/texts',
  'public_domain',
  -- Loaded from apps/api/data/photo_recipes.json, never crawled.
  false,
  'Public domain',
  'https://rightsstatements.org/page/NoC-US/1.0/',
  'Scans from the Internet Archive; each recipe names its book',
  'Public domain in the US (published before 1929). Pages were read from '
  'scans by hand for TYL-194; nothing is crawled.'
)
on conflict (domain) do update set
  name = excluded.name,
  homepage_url = excluded.homepage_url,
  content_rights = excluded.content_rights,
  crawl_enabled = excluded.crawl_enabled,
  license_name = excluded.license_name,
  license_url = excluded.license_url,
  attribution = excluded.attribution,
  crawl_notes = excluded.crawl_notes;
