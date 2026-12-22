// Runs every migration against PGlite (in-process Postgres) with a minimal
// stand-in for Supabase's auth schema, then checks diet tagging and RLS.
import { PGlite } from '@electric-sql/pglite'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { before, describe, it } from 'node:test'

const migrationsDir = new URL('../migrations/', import.meta.url)

const ALICE = '00000000-0000-0000-0000-00000000000a'
const BOB = '00000000-0000-0000-0000-00000000000b'

const stubDir = new URL('./', import.meta.url)
const SUPABASE_STUB = await readFile(
  new URL('supabase_stub.sql', stubDir),
  'utf8',
)
const GRANTS = await readFile(new URL('grants.sql', stubDir), 'utf8')

let db

/** Run fn as a Supabase role (and user, for authenticated), then reset. */
async function as(role, userId, fn) {
  await db.exec(`set role ${role}`)
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [
    userId ?? '',
  ])
  try {
    return await fn()
  } finally {
    await db.exec('reset role')
  }
}

// Seeded ingredients (e.g. soy sauce) are reused, with the test's categories.
async function ingredient(name, contains = []) {
  const { rows } = await db.query(
    `insert into ingredients (name, contains) values ($1, $2)
     on conflict ((lower(name))) do update set contains = excluded.contains
     returning id`,
    [name, contains],
  )
  return rows[0].id
}

async function recipe(title, lines, extra = {}) {
  const { rows } = await db.query(
    `insert into recipes (title, source_url, status, visibility, added_by)
     values ($1, $2, $3, $4, $5) returning id`,
    [
      title,
      extra.url ?? `https://example.com/${encodeURIComponent(title)}`,
      extra.status ?? 'active',
      extra.visibility ?? 'public',
      extra.addedBy ?? null,
    ],
  )
  const id = rows[0].id
  for (const [lineNo, options] of lines.entries()) {
    for (const [i, ingredientId] of options.entries()) {
      await db.query(
        `insert into recipe_ingredients (recipe_id, line_no, option_no, raw_text, ingredient_id)
         values ($1, $2, $3, 'line', $4)`,
        [id, lineNo, i + 1, ingredientId],
      )
    }
  }
  return id
}

async function meetsDiet(recipeId, diet) {
  const { rows } = await db.query('select recipe_meets_diet($1, $2) as ok', [
    recipeId,
    diet,
  ])
  return rows[0].ok
}

before(async () => {
  db = new PGlite()
  await db.exec(SUPABASE_STUB)
  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort()
  for (const file of files) {
    await db.exec(await readFile(new URL(file, migrationsDir), 'utf8'))
  }
  await db.exec(GRANTS)
  await db.exec(`insert into auth.users (id) values ('${ALICE}'), ('${BOB}')`)
})

describe('data API grants', () => {
  // TYL-117: since October 30, 2026, Supabase grants new tables nothing. A
  // migration that creates a table must grant it, or supabase-js and the API
  // get "permission denied". (The test setup grants no tables itself.)
  it('grants every table in public to each role', async () => {
    const { rows } = await db.query(`
      select c.relname as name,
        has_table_privilege('anon', c.oid, 'select') as anon,
        -- Each privilege on its own: a list is true when any one is held.
        (select bool_and(has_table_privilege('authenticated', c.oid, p))
          from unnest(array['select', 'insert', 'update', 'delete']) p) as authenticated,
        (select bool_and(has_table_privilege('service_role', c.oid, p))
          from unnest(array['select', 'insert', 'update', 'delete']) p) as service
      from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
      order by 1`)
    assert.ok(rows.length > 0)
    const missing = rows
      .filter((r) => !(r.anon && r.authenticated && r.service))
      .map((r) => r.name)
    assert.deepEqual(missing, [], 'grant these tables in their migration')
  })
})

describe('reference data', () => {
  it('seeds diets, cuisines and store chains', async () => {
    const { rows } = await db.query(`
      select (select count(*) from diets)::int as diets,
             (select count(*) from cuisines)::int as cuisines,
             (select price_source from store_chains where slug = 'harris_teeter') as ht
    `)
    assert.ok(rows[0].diets >= 5)
    assert.ok(rows[0].cuisines >= 20)
    assert.equal(rows[0].ht, 'kroger_api')
  })

  it('seeds one shared price per ingredient from each source', async () => {
    // A public baseline and a hand estimate can both price an ingredient
    // (TYL-61); the baseline wins, and neither repeats.
    const { rows } = await db.query(`
      select (select count(*) from prices where source in ('baseline_bls', 'baseline_usda', 'seed'))::int as prices,
             (select count(distinct (ingredient_id, source)) from prices
                where source in ('baseline_bls', 'baseline_usda', 'seed'))::int as priced
    `)
    assert.ok(rows[0].prices >= 100)
    assert.equal(rows[0].prices, rows[0].priced)
  })

  it('rejects unknown ingredient categories', async () => {
    await assert.rejects(ingredient('mystery', ['plutonium']))
  })
})

describe('recipe_meets_diet', () => {
  let tofu, rice, fishSauce, soySauce, chickenStock, unmapped

  before(async () => {
    tofu = await ingredient('tofu', ['soy'])
    rice = await ingredient('rice')
    fishSauce = await ingredient('fish sauce', ['fish'])
    soySauce = await ingredient('soy sauce', ['soy', 'gluten'])
    chickenStock = await ingredient('chicken stock', ['poultry'])
    unmapped = null
  })

  it('accepts a recipe when every line has a fitting option', async () => {
    // "2 tbsp fish sauce (or soy sauce)" is one line with two options.
    const id = await recipe('Tofu stir fry', [
      [tofu],
      [rice],
      [fishSauce, soySauce],
    ])
    assert.equal(await meetsDiet(id, 'vegetarian'), true)
    assert.equal(await meetsDiet(id, 'vegan'), true)
    assert.equal(await meetsDiet(id, 'gluten_free'), true) // fish sauce option is gluten-free
  })

  it('rejects a recipe with a required line that breaks the diet', async () => {
    const id = await recipe('Chicken soup', [[chickenStock], [rice]])
    assert.equal(await meetsDiet(id, 'vegetarian'), false)
    assert.equal(await meetsDiet(id, 'pescatarian'), false)
  })

  it("returns null when it can't tell (unmapped ingredient)", async () => {
    const id = await recipe('Mystery bowl', [[rice], [unmapped]])
    assert.equal(await meetsDiet(id, 'vegetarian'), null)
  })

  it('prefers false over unknown', async () => {
    const id = await recipe('Mixed', [[chickenStock], [unmapped]])
    assert.equal(await meetsDiet(id, 'vegetarian'), false)
  })

  it('ignores optional lines', async () => {
    const id = await recipe('Rice with optional chicken', [[rice]])
    await db.query(
      `insert into recipe_ingredients (recipe_id, line_no, raw_text, ingredient_id, is_optional)
       values ($1, 9, 'chicken stock (optional)', $2, true)`,
      [id, chickenStock],
    )
    assert.equal(await meetsDiet(id, 'vegetarian'), true)
  })
})

describe('row level security', () => {
  let publicRecipe, privateRecipe, draftRecipe

  before(async () => {
    const rice = await ingredient('jasmine rice')
    publicRecipe = await recipe('Public', [[rice]])
    privateRecipe = await recipe('Alice private', [[rice]], {
      visibility: 'private',
      addedBy: ALICE,
    })
    draftRecipe = await recipe('Draft', [[rice]], { status: 'needs_review' })
  })

  it('shows anonymous users only public, active recipes', async () => {
    const ids = await as('anon', null, async () =>
      (await db.query('select id from recipes')).rows.map((r) => r.id),
    )
    assert.ok(ids.includes(publicRecipe))
    assert.ok(!ids.includes(privateRecipe))
    assert.ok(!ids.includes(draftRecipe))
  })

  it("hides a private recipe's ingredients from other users", async () => {
    const count = (userId) =>
      as('authenticated', userId, async () => {
        const { rows } = await db.query(
          'select count(*)::int as n from recipe_ingredients where recipe_id = $1',
          [privateRecipe],
        )
        return rows[0].n
      })
    assert.equal(await count(ALICE), 1)
    assert.equal(await count(BOB), 0)
  })

  it('keeps meal plans and their entries private', async () => {
    await as('authenticated', ALICE, async () => {
      const { rows } = await db.query(
        `insert into meal_plans (user_id, week_start) values ($1, '2026-10-05') returning id`,
        [ALICE],
      )
      await db.query(
        'insert into meal_plan_entries (meal_plan_id, recipe_id, scale) values ($1, $2, 2)',
        [rows[0].id, publicRecipe],
      )
    })
    const bobSees = await as('authenticated', BOB, async () => {
      const plans = await db.query('select count(*)::int as n from meal_plans')
      const entries = await db.query(
        'select count(*)::int as n from meal_plan_entries',
      )
      return plans.rows[0].n + entries.rows[0].n
    })
    assert.equal(bobSees, 0)
  })

  it("won't let a user create rows for someone else", async () => {
    await assert.rejects(
      as('authenticated', BOB, () =>
        db.query(
          `insert into meal_plans (user_id, week_start) values ($1, '2026-10-12')`,
          [ALICE],
        ),
      ),
    )
  })

  it('lets users add private prices but not store prices', async () => {
    const { rows } = await db.query(
      `select id from ingredients where name = 'tofu'`,
    )
    const tofu = rows[0].id
    await as('authenticated', ALICE, () =>
      db.query(
        `insert into prices (source, ingredient_id, user_id, price_cents, quantity, unit)
         values ('user', $1, $2, 249, 14, 'oz')`,
        [tofu, ALICE],
      ),
    )
    await assert.rejects(
      as('authenticated', ALICE, () =>
        db.query(
          `insert into prices (source, ingredient_id, price_cents, quantity, unit)
           values ('store_api', $1, 199, 14, 'oz')`,
          [tofu],
        ),
      ),
    )
    const bobSees = await as('authenticated', BOB, async () => {
      const r = await db.query(
        'select count(*)::int as n from prices where user_id is not null',
      )
      return r.rows[0].n
    })
    assert.equal(bobSees, 0)
  })
})

describe('diet customization', () => {
  const CAROL = '00000000-0000-0000-0000-00000000000c'
  const ids = {}
  let parmesanPasta, tacos, tacosEitherTortilla, pestoPasta, baconPasta

  const idOf = async (name) =>
    (
      await db.query('select id from ingredients where lower(name) = $1', [
        name,
      ])
    ).rows[0].id
  const fit = async (recipeId, userId) =>
    (
      await db.query('select recipe_fit_for_user($1, $2) as s', [
        recipeId,
        userId,
      ])
    ).rows[0].s
  const setProfile = (fields) =>
    db.query(
      `insert into profiles (user_id, avoid_categories, allergens, strict_may_contain)
       values ($1, $2, $3, $4)
       on conflict (user_id) do update set avoid_categories = excluded.avoid_categories,
         allergens = excluded.allergens, strict_may_contain = excluded.strict_may_contain`,
      [
        CAROL,
        fields.avoid ?? [],
        fields.allergens ?? [],
        fields.strict ?? false,
      ],
    )

  before(async () => {
    await db.query('insert into auth.users (id) values ($1)', [CAROL])
    await db.query(
      `insert into user_diets (user_id, diet_slug) values ($1, 'vegetarian')`,
      [CAROL],
    )
    for (const name of [
      'pasta',
      'parmesan',
      'flour tortillas',
      'corn tortillas',
      'canned black beans',
      'bacon',
    ]) {
      ids[name] = await idOf(name)
    }
    const { rows } = await db.query(
      `insert into ingredients (name, contains, may_contain) values ('test pesto', '{dairy}', '{tree_nut}')
       returning id`,
    )
    ids.pesto = rows[0].id
    parmesanPasta = await recipe('Cacio e pepe', [[ids.pasta], [ids.parmesan]])
    tacos = await recipe('Bean tacos', [
      [ids['flour tortillas']],
      [ids['canned black beans']],
    ])
    tacosEitherTortilla = await recipe('Bean tacos (any tortilla)', [
      [ids['flour tortillas'], ids['corn tortillas']],
      [ids['canned black beans']],
    ])
    pestoPasta = await recipe('Pesto pasta', [[ids.pasta], [ids.pesto]])
    baconPasta = await recipe('Carbonara', [[ids.pasta], [ids.bacon]])
  })

  it('keeps "may contain" out of recipe diet labels', async () => {
    // Parmesan is fine for plain vegetarian; rennet isn't part of that preset.
    assert.equal(await meetsDiet(parmesanPasta, 'vegetarian'), true)
    // Flour tortillas may contain lard, so the label isn't earned outright.
    assert.equal(await meetsDiet(tacos, 'vegetarian'), null)
    assert.equal(await meetsDiet(tacosEitherTortilla, 'vegetarian'), true)
  })

  it('flags may-contain ingredients for a check by default', async () => {
    await setProfile({})
    assert.equal(await fit(parmesanPasta, CAROL), 'fits')
    assert.equal(await fit(tacos, CAROL), 'check_label')
    assert.equal(await fit(tacosEitherTortilla, CAROL), 'fits')
  })

  it('adds extra exclusions on top of a preset', async () => {
    await setProfile({ avoid: ['animal_rennet'] })
    assert.equal(await fit(parmesanPasta, CAROL), 'check_label')
    await setProfile({ avoid: ['animal_rennet'], strict: true })
    assert.equal(await fit(parmesanPasta, CAROL), 'excluded')
    assert.equal(await fit(tacos, CAROL), 'excluded')
  })

  it('treats allergies as strict regardless of the setting', async () => {
    await setProfile({ allergens: ['tree_nut'], strict: false })
    assert.equal(await fit(pestoPasta, CAROL), 'excluded')
  })

  it('supports narrower presets like no pork', async () => {
    assert.equal(await meetsDiet(baconPasta, 'no_pork'), false)
    assert.equal(await meetsDiet(baconPasta, 'no_red_meat'), false)
    assert.equal(await meetsDiet(parmesanPasta, 'no_pork'), true)
  })

  it('stores soft goals as either specific days or a weekly count', async () => {
    // Meatless Mondays, and four vegetarian dinners a week.
    await db.query(
      `insert into user_diet_goals (user_id, diet_slug, days, meal) values ($1, 'vegetarian', '{1}', 'dinner')`,
      [CAROL],
    )
    await db.query(
      `insert into user_diet_goals (user_id, diet_slug, per_week, meal) values ($1, 'vegetarian', 4, 'dinner')`,
      [CAROL],
    )
    for (const bad of [
      `insert into user_diet_goals (user_id, diet_slug, days, per_week) values ($1, 'vegetarian', '{1}', 2)`,
      `insert into user_diet_goals (user_id, diet_slug) values ($1, 'vegetarian')`,
      `insert into user_diet_goals (user_id, diet_slug, days) values ($1, 'vegetarian', '{8}')`,
    ]) {
      await assert.rejects(db.query(bad, [CAROL]))
    }
  })

  it('stores weights between -1 and 1 and keeps them private', async () => {
    await db.query(
      `insert into user_category_weights (user_id, category, weight) values ($1, 'meat', -0.5)`,
      [CAROL],
    )
    await assert.rejects(
      db.query(
        `insert into user_category_weights (user_id, category, weight) values ($1, 'fish', 2)`,
        [CAROL],
      ),
    )
    const bobSees = await as('authenticated', BOB, async () => {
      const goals = await db.query(
        'select count(*)::int as n from user_diet_goals',
      )
      const weights = await db.query(
        'select count(*)::int as n from user_category_weights',
      )
      return goals.rows[0].n + weights.rows[0].n
    })
    assert.equal(bobSees, 0)
  })
})

describe('import_recipe', () => {
  const payload = (url, extra = {}) => ({
    added_by: ALICE,
    source: { domain: 'www.example-blog.com', name: 'Example Blog' },
    recipe: {
      source_url: url,
      title: 'Black bean chili',
      image_url: 'https://example-blog.com/chili.jpg',
      servings: 6,
      total_minutes: 45,
      summary: "The author's own headnote",
      instructions: ['Their step one'],
    },
    cuisines: ['mexican', 'Dairy-Free'],
    ingredients: [
      { line_no: 0, raw_text: '2 cans black beans', section: '' },
      { line_no: 1, raw_text: '1 onion, diced', section: 'Toppings' },
      { line_no: 2, raw_text: '' },
    ],
    ...extra,
  })

  const importRecipe = (p) =>
    as('service_role', null, async () => {
      const { rows } = await db.query('select import_recipe($1) as r', [p])
      return rows[0].r
    })

  it('stores a link-only recipe privately, without the author’s text', async () => {
    const r = await importRecipe(payload('https://example-blog.com/chili/'))
    assert.equal(r.created, true)
    assert.equal(r.visibility, 'private')
    assert.equal(r.status, 'needs_review')

    const { rows } = await db.query(
      `select r.summary, r.instructions, r.image_url, s.domain, s.content_rights,
              (select array_agg(raw_text order by line_no) from recipe_ingredients where recipe_id = r.id) as lines,
              (select array_agg(section order by line_no) from recipe_ingredients where recipe_id = r.id) as sections,
              (select array_agg(cuisine_slug) from recipe_cuisines where recipe_id = r.id) as cuisines,
              exists (select 1 from user_saved_recipes where recipe_id = r.id and user_id = $2) as saved
       from recipes r join recipe_sources s on s.id = r.source_id where r.id = $1`,
      [r.recipe_id, ALICE],
    )
    const got = rows[0]
    assert.equal(got.domain, 'example-blog.com')
    assert.equal(got.content_rights, 'link_only')
    assert.equal(got.summary, null)
    assert.equal(got.instructions, null)
    assert.equal(got.image_url, 'https://example-blog.com/chili.jpg')
    assert.deepEqual(got.lines, ['2 cans black beans', '1 onion, diced'])
    assert.deepEqual(got.sections, [null, 'Toppings'])
    assert.deepEqual(got.cuisines, ['mexican'])
    assert.equal(got.saved, true)
  })

  it('dedupes on the canonical URL and shares it with the next importer', async () => {
    const url = 'https://example-blog.com/lentil-soup/'
    const first = await importRecipe(payload(url))
    const second = await importRecipe({ ...payload(url), added_by: BOB })
    assert.equal(second.created, false)
    assert.equal(second.recipe_id, first.recipe_id)

    const visibleTo = (user) =>
      as('authenticated', user, async () => {
        const { rows } = await db.query(
          'select count(*)::int as n from recipes where id = $1',
          [first.recipe_id],
        )
        return rows[0].n
      })
    assert.equal(await visibleTo(ALICE), 1)
    assert.equal(await visibleTo(BOB), 1)
  })

  it('does not let a saved row expose a hand-typed private recipe', async () => {
    const handTyped = await recipe('Alice’s own', [], {
      url: null,
      visibility: 'private',
      addedBy: ALICE,
    })
    await db.query('update recipes set source_url = null where id = $1', [
      handTyped,
    ])
    await db.query(
      'insert into user_saved_recipes (user_id, recipe_id) values ($1, $2)',
      [BOB, handTyped],
    )
    const n = await as('authenticated', BOB, async () => {
      const { rows } = await db.query(
        'select count(*)::int as n from recipes where id = $1',
        [handTyped],
      )
      return rows[0].n
    })
    assert.equal(n, 0)
  })

  it('makes approved sources public and keeps text only when rights allow', async () => {
    await db.query(
      `insert into recipe_sources (name, domain, content_rights, crawl_enabled)
       values ('MyPlate', 'myplate.gov', 'public_domain', true)`,
    )
    const r = await importRecipe({
      ...payload('https://www.myplate.gov/recipes/veggie-chili'),
      source: { domain: 'www.myplate.gov', name: 'MyPlate Kitchen' },
    })
    assert.equal(r.visibility, 'public')
    const { rows } = await db.query(
      'select summary, instructions from recipes where id = $1',
      [r.recipe_id],
    )
    assert.equal(rows[0].summary, "The author's own headnote")
    assert.deepEqual(rows[0].instructions, ['Their step one'])
  })

  it('drops the image for an opted-out source and keeps it private', async () => {
    await db.query(
      `insert into recipe_sources (name, domain, crawl_enabled, opted_out_at)
       values ('Gone', 'opted-out.example', true, now())`,
    )
    const r = await importRecipe({
      ...payload('https://opted-out.example/stew/'),
      source: { domain: 'opted-out.example' },
    })
    assert.equal(r.visibility, 'private')
    const { rows } = await db.query(
      'select image_url from recipes where id = $1',
      [r.recipe_id],
    )
    assert.equal(rows[0].image_url, null)
  })

  it('refuses callers other than the API', async () => {
    await assert.rejects(
      as('authenticated', ALICE, () =>
        db.query('select import_recipe($1)', [payload('https://x.example/a/')]),
      ),
      /only callable by the API/,
    )
  })

  it('requires a title, URL and domain', async () => {
    await assert.rejects(
      importRecipe({
        ...payload('https://x.example/b/'),
        recipe: { source_url: 'https://x.example/b/' },
      }),
      /required/,
    )
  })
})

describe('crawler', () => {
  const asApi = (sql, params) =>
    as('service_role', null, async () => (await db.query(sql, params)).rows)

  async function source(domain) {
    const { rows } = await db.query(
      `insert into recipe_sources (name, domain, crawl_enabled)
       values ($1, $1, true) returning id`,
      [domain],
    )
    return rows[0].id
  }

  const enqueue = async (sourceId, entries) =>
    (
      await asApi('select crawl_enqueue($1, $2) as n', [
        sourceId,
        JSON.stringify(entries),
      ])
    )[0].n

  const pageStatus = async (url) =>
    (
      await db.query(
        'select status, attempts from crawl_pages where url = $1',
        [url],
      )
    ).rows[0]

  it('queues new URLs once and re-queues them only when lastmod moves', async () => {
    const src = await source('queue.example')
    const a = 'https://queue.example/a/'
    const b = 'https://queue.example/b/'
    assert.equal(
      await enqueue(src, [
        { url: a, lastmod: '2026-09-01T00:00:00Z' },
        { url: b, lastmod: null },
        { url: b, lastmod: null },
        { url: '' },
      ]),
      2,
    )

    await db.query(
      `update crawl_pages set status = 'imported', fetched_lastmod = lastmod where url in ($1, $2)`,
      [a, b],
    )
    assert.equal(
      await enqueue(src, [
        { url: a, lastmod: '2026-09-01T00:00:00Z' },
        { url: b, lastmod: null },
      ]),
      0,
    )
    assert.equal(
      await enqueue(src, [{ url: a, lastmod: '2026-09-15T00:00:00Z' }]),
      1,
    )
    assert.equal((await pageStatus(a)).status, 'pending')
    assert.equal((await pageStatus(b)).status, 'imported')
  })

  it('never re-queues blocked or disallowed pages, and retries errors 3 times', async () => {
    const src = await source('stubborn.example')
    const blocked = 'https://stubborn.example/blocked/'
    const flaky = 'https://stubborn.example/flaky/'
    await enqueue(src, [{ url: blocked }, { url: flaky }])
    await db.query(`update crawl_pages set status = 'blocked' where url = $1`, [
      blocked,
    ])
    await db.query(
      `update crawl_pages set status = 'error', attempts = 2 where url = $1`,
      [flaky],
    )
    assert.equal(
      await enqueue(src, [{ url: blocked, lastmod: '2026-10-01T00:00:00Z' }]),
      1,
    )
    assert.equal((await pageStatus(blocked)).status, 'blocked')

    await db.query(`update crawl_pages set attempts = 3 where url = $1`, [
      flaky,
    ])
    assert.equal(await enqueue(src, []), 0)
    // A real change gives an errored page a fresh start.
    assert.equal(
      await enqueue(src, [{ url: flaky, lastmod: '2026-10-02T00:00:00Z' }]),
      1,
    )
    assert.deepEqual(await pageStatus(flaky), {
      status: 'pending',
      attempts: 0,
    })
  })

  it('does not let one source claim another source’s URL', async () => {
    const mine = await source('mine.example')
    const theirs = await source('theirs.example')
    const url = 'https://mine.example/x/'
    await enqueue(mine, [{ url }])
    await enqueue(theirs, [{ url, lastmod: '2026-10-01T00:00:00Z' }])
    const { rows } = await db.query(
      'select source_id, lastmod from crawl_pages where url = $1',
      [url],
    )
    assert.deepEqual(rows, [{ source_id: mine, lastmod: null }])
  })

  it('refreshes a changed recipe under the same content rules', async () => {
    await source('refresh.example')
    const base = {
      added_by: null,
      source: { domain: 'refresh.example' },
      recipe: {
        source_url: 'https://refresh.example/chili/',
        title: 'Chili',
        summary: 'Their headnote',
        instructions: ['Their step'],
      },
      cuisines: ['mexican'],
      ingredients: [{ line_no: 0, raw_text: '1 can beans' }],
    }
    const imp = async (p) =>
      (await asApi('select import_recipe($1) as r', [p]))[0].r
    const first = await imp(base)
    assert.equal(first.visibility, 'public')
    await db.query(`update recipes set status = 'active' where id = $1`, [
      first.recipe_id,
    ])

    const changed = {
      ...base,
      recipe: { ...base.recipe, title: 'Better chili' },
      cuisines: ['american'],
      ingredients: [
        { line_no: 0, raw_text: '2 cans beans' },
        { line_no: 1, raw_text: '1 onion' },
      ],
    }
    const skipped = await imp(changed)
    assert.deepEqual([skipped.created, skipped.updated], [false, false])

    const refreshed = await imp({ ...changed, refresh: true })
    assert.deepEqual(
      [
        refreshed.recipe_id,
        refreshed.created,
        refreshed.updated,
        refreshed.status,
      ],
      [first.recipe_id, false, true, 'needs_review'],
    )
    const { rows } = await db.query(
      `select r.title, r.summary, r.instructions,
              (select array_agg(raw_text order by line_no) from recipe_ingredients where recipe_id = r.id) as lines,
              (select array_agg(cuisine_slug) from recipe_cuisines where recipe_id = r.id) as cuisines
       from recipes r where r.id = $1`,
      [first.recipe_id],
    )
    assert.deepEqual(rows[0], {
      title: 'Better chili',
      summary: null,
      instructions: null,
      lines: ['2 cans beans', '1 onion'],
      cuisines: ['american'],
    })
  })

  it('does not refresh a hidden or removed recipe', async () => {
    await source('hidden.example')
    const p = {
      source: { domain: 'hidden.example' },
      recipe: { source_url: 'https://hidden.example/x/', title: 'X' },
    }
    const { recipe_id } = (await asApi('select import_recipe($1) as r', [p]))[0]
      .r
    await db.query(`update recipes set status = 'removed' where id = $1`, [
      recipe_id,
    ])
    const r = (
      await asApi('select import_recipe($1) as r', [
        { ...p, recipe: { ...p.recipe, title: 'Y' }, refresh: true },
      ])
    )[0].r
    assert.equal(r.updated, false)
    assert.equal(r.status, 'removed')
  })

  it('opting a source out hides its public recipes but not private copies', async () => {
    const src = await source('leaving.example')
    const pub = await recipe('Leaving public', [], {
      url: 'https://leaving.example/pub/',
    })
    const priv = await recipe('Leaving private', [], {
      url: 'https://leaving.example/priv/',
      visibility: 'private',
      addedBy: ALICE,
    })
    await db.query('update recipes set source_id = $1 where id in ($2, $3)', [
      src,
      pub,
      priv,
    ])
    const [{ n }] = await asApi('select opt_out_source($1) as n', [src])
    assert.equal(n, 1)

    const { rows } = await db.query(
      `select (select status from recipes where id = $2) as pub,
              (select status from recipes where id = $3) as priv,
              s.crawl_enabled, s.opted_out_at is not null as opted_out
       from recipe_sources s where s.id = $1`,
      [src, pub, priv],
    )
    assert.deepEqual(rows[0], {
      pub: 'hidden',
      priv: 'active',
      crawl_enabled: false,
      opted_out: true,
    })
  })

  it('keeps the crawl tables and functions away from users', async () => {
    const src = await source('private-queue.example')
    await enqueue(src, [{ url: 'https://private-queue.example/a/' }])
    await db.query('insert into crawl_runs (source_id) values ($1)', [src])
    for (const [role, user] of [
      ['anon', null],
      ['authenticated', ALICE],
    ]) {
      const counts = await as(role, user, async () => {
        const pages = await db.query(
          'select count(*)::int as n from crawl_pages',
        )
        const runs = await db.query('select count(*)::int as n from crawl_runs')
        return [pages.rows[0].n, runs.rows[0].n]
      })
      assert.deepEqual(counts, [0, 0])
      await assert.rejects(
        as(role, user, () =>
          db.query('select crawl_enqueue($1, $2)', [src, '[]']),
        ),
        /only callable by the API/,
      )
      await assert.rejects(
        as(role, user, () => db.query('select opt_out_source($1)', [src])),
        /only callable by the API/,
      )
    }
  })
})

describe('browser import', () => {
  const imp = (p) =>
    as('service_role', null, async () => {
      const { rows } = await db.query('select import_recipe($1) as r', [p])
      return rows[0].r
    })

  const page = (url, user, title = 'Chana masala', extra = {}) => ({
    added_by: user,
    origin: 'browser',
    source: { domain: 'blocked-blog.example', name: 'Blocked Blog' },
    recipe: {
      source_url: url,
      title,
      summary: 'Their headnote',
      instructions: ['Their step'],
    },
    ingredients: [{ line_no: 0, raw_text: '1 can chickpeas' }],
    ...extra,
  })

  const row = async (id) =>
    (
      await db.query(
        `select origin, visibility, added_by, title, summary, instructions,
                (select array_agg(raw_text order by line_no) from recipe_ingredients where recipe_id = r.id) as lines
         from recipes r where id = $1`,
        [id],
      )
    ).rows[0]

  it('keeps a private copy for the user, without the author’s text', async () => {
    const r = await imp(page('https://blocked-blog.example/chana/', ALICE))
    assert.deepEqual([r.created, r.visibility], [true, 'private'])
    const got = await row(r.recipe_id)
    assert.equal(got.origin, 'browser')
    assert.equal(got.added_by, ALICE)
    assert.equal(got.summary, null)
    assert.equal(got.instructions, null)
    assert.deepEqual(got.lines, ['1 can chickpeas'])
  })

  it('gives each user their own copy, so made-up data reaches no one else', async () => {
    const url = 'https://blocked-blog.example/forged/'
    const fake = await imp(page(url, ALICE, 'Totally real recipe'))
    const bobs = await imp(page(url, BOB, 'Chana masala'))
    assert.notEqual(bobs.recipe_id, fake.recipe_id)
    assert.equal((await row(bobs.recipe_id)).title, 'Chana masala')

    // Bob can't see Alice's copy, and a server import doesn't reuse it.
    const seen = await as('authenticated', BOB, async () => {
      const { rows } = await db.query(
        'select count(*)::int as n from recipes where id = $1',
        [fake.recipe_id],
      )
      return rows[0].n
    })
    assert.equal(seen, 0)
    const fetched = await imp({ ...page(url, BOB), origin: undefined })
    assert.notEqual(fetched.recipe_id, fake.recipe_id)
    assert.equal((await row(fetched.recipe_id)).origin, 'fetched')
  })

  it('updates the user’s copy when they import the page again', async () => {
    const url = 'https://blocked-blog.example/again/'
    const first = await imp(page(url, ALICE, 'Draft title'))
    const again = await imp(
      page(url, ALICE, 'Final title', {
        ingredients: [
          { line_no: 0, raw_text: '2 cans chickpeas' },
          { line_no: 1, raw_text: '1 onion' },
        ],
      }),
    )
    assert.deepEqual(
      [again.recipe_id, again.created, again.updated],
      [first.recipe_id, false, true],
    )
    const got = await row(first.recipe_id)
    assert.equal(got.title, 'Final title')
    assert.deepEqual(got.lines, ['2 cans chickpeas', '1 onion'])
  })

  it('reuses a recipe Sous fetched itself instead of the browser’s data', async () => {
    const url = 'https://blocked-blog.example/trusted/'
    const trusted = await imp({
      ...page(url, BOB, 'Trusted title'),
      origin: undefined,
    })
    const r = await imp(page(url, ALICE, 'Browser title'))
    assert.deepEqual([r.recipe_id, r.created], [trusted.recipe_id, false])
    assert.equal((await row(trusted.recipe_id)).title, 'Trusted title')
    const { rows } = await db.query(
      'select 1 from user_saved_recipes where user_id = $1 and recipe_id = $2',
      [ALICE, trusted.recipe_id],
    )
    assert.equal(rows.length, 1)
  })

  it('never makes browser data public, even from an approved source', async () => {
    await db.query(
      `insert into recipe_sources (name, domain, crawl_enabled) values ('Approved', 'approved-blog.example', true)`,
    )
    const r = await imp({
      ...page('https://approved-blog.example/x/', ALICE),
      source: { domain: 'approved-blog.example' },
    })
    assert.equal(r.visibility, 'private')
    await assert.rejects(
      db.query(`update recipes set visibility = 'public' where id = $1`, [
        r.recipe_id,
      ]),
      /recipes_browser_private/,
    )
  })

  it('never lets browser data name a source that everyone sees', async () => {
    await imp({
      ...page('https://fresh-blog.example/x/', ALICE),
      source: {
        domain: 'fresh-blog.example',
        name: 'Scam Recipes',
        homepage_url: 'https://scam.example/',
      },
    })
    const { rows } = await db.query(
      `select name, homepage_url from recipe_sources where domain = 'fresh-blog.example'`,
    )
    assert.deepEqual(rows[0], {
      name: 'fresh-blog.example',
      homepage_url: 'https://fresh-blog.example/',
    })

    // An existing source keeps its name.
    await db.query(
      `insert into recipe_sources (name, domain) values ('Named Blog', 'named-blog.example')`,
    )
    await imp({
      ...page('https://named-blog.example/renamed/', ALICE),
      source: { domain: 'named-blog.example', name: 'Renamed' },
    })
    const kept = await db.query(
      `select name from recipe_sources where domain = 'named-blog.example'`,
    )
    assert.equal(kept.rows[0].name, 'Named Blog')
  })

  it('requires a user and a known origin', async () => {
    await assert.rejects(
      imp(page('https://blocked-blog.example/a/', null)),
      /needs added_by/,
    )
    await assert.rejects(
      imp({
        ...page('https://blocked-blog.example/b/', ALICE),
        origin: 'email',
      }),
      /origin must be/,
    )
  })
})

describe('ingredient parsing', () => {
  const ingredientId = async (name) =>
    (
      await db.query('select id from ingredients where lower(name) = $1', [
        name,
      ])
    ).rows[0]?.id
  const match = async (candidates) =>
    (await db.query('select match_ingredient($1) as id', [candidates])).rows[0]
      .id

  it('seeds aliases that all point at real ingredients', async () => {
    const { rows } = await db.query(
      'select count(*)::int as n from ingredient_aliases',
    )
    // Seed migration + more_ingredients + everyday_ingredients (TYL-60).
    // + ingredients_from_recipes + ponzu_powdered_milk + croutons_crostini_nondairy_milk
    // + canned_legume_cups + ingredients_round_4 (TYL-60), less the 4 it moved.
    assert.equal(rows[0].n, 159 + 283 + 235 + 322 + 6 + 9 + 3 + 584 - 4)
    assert.equal(await match(['fettuccine pasta']), await ingredientId('pasta'))
    // TYL-102: "3 cups cooked beans" is bought canned, not dried.
    assert.equal(
      await match(['canned beans', 'beans']),
      await ingredientId('canned white beans'),
    )
    assert.equal(await match(['green onions']), await ingredientId('scallions'))
    assert.equal(await match(['kosher salt']), await ingredientId('salt'))
  })

  it('takes the first candidate that names an ingredient or alias', async () => {
    const canned = await ingredientId('canned chickpeas')
    assert.equal(
      await match(['canned chickpeas', 'chickpeas', 'dried chickpeas']),
      canned,
    )
    assert.equal(
      await match(['large ripe avocados', 'ripe avocados', 'avocados']),
      await ingredientId('avocado'),
    )
    assert.equal(await match(['dragon fruit', 'dragon fruits']), null)
    assert.equal(await match([]), null)
  })

  it('stores parsed lines, alternatives as options, and flags what it cannot match', async () => {
    const id = await recipe('Parsed stew', [])
    const n = (
      await as('service_role', null, () =>
        db.query('select set_recipe_ingredients($1, $2) as n', [
          id,
          JSON.stringify([
            {
              line_no: 0,
              raw_text: '1 (15 oz) can chickpeas',
              name: 'chickpeas',
              candidates: ['canned chickpeas', 'chickpeas'],
              quantity: 15,
              unit: 'oz',
              note: '1 can',
              parse_confidence: 0.96,
            },
            {
              line_no: 1,
              option_no: 1,
              raw_text: '2 tbsp yuzu kosho (or soy sauce)',
              name: 'yuzu kosho',
              candidates: ['yuzu kosho'],
              quantity: 2,
              unit: 'tbsp',
            },
            {
              line_no: 1,
              option_no: 2,
              raw_text: '2 tbsp yuzu kosho (or soy sauce)',
              name: 'soy sauce',
              candidates: ['soy sauce'],
              quantity: 2,
              unit: 'tbsp',
              needs_review: true,
            },
            { line_no: 2, raw_text: 'For the topping:' },
            { line_no: 3, raw_text: '' },
          ]),
        ]),
      )
    ).rows[0].n
    assert.equal(n, 4)
    const { rows } = await db.query(
      `select line_no, option_no, name, ingredient_id is not null as matched, quantity::float,
              unit, note, needs_review
       from recipe_ingredients where recipe_id = $1 order by line_no, option_no`,
      [id],
    )
    assert.deepEqual(rows, [
      {
        line_no: 0,
        option_no: 1,
        name: 'chickpeas',
        matched: true,
        quantity: 15,
        unit: 'oz',
        note: '1 can',
        needs_review: false,
      },
      {
        line_no: 1,
        option_no: 1,
        name: 'yuzu kosho',
        matched: false,
        quantity: 2,
        unit: 'tbsp',
        note: null,
        needs_review: true,
      },
      {
        line_no: 1,
        option_no: 2,
        name: 'soy sauce',
        matched: true,
        quantity: 2,
        unit: 'tbsp',
        note: null,
        needs_review: true,
      },
      {
        line_no: 2,
        option_no: 1,
        name: null,
        matched: false,
        quantity: null,
        unit: null,
        note: null,
        needs_review: false,
      },
    ])
  })

  it('replaces the lines when a recipe is parsed again', async () => {
    const id = await recipe('Reparsed', [])
    const set = (rows) =>
      as('service_role', null, () =>
        db.query('select set_recipe_ingredients($1, $2)', [
          id,
          JSON.stringify(rows),
        ]),
      )
    await set([{ line_no: 0, raw_text: 'old line', name: 'old' }])
    await set([
      { line_no: 0, raw_text: '1 onion', name: 'onion', candidates: ['onion'] },
    ])
    const { rows } = await db.query(
      'select raw_text, name from recipe_ingredients where recipe_id = $1',
      [id],
    )
    assert.deepEqual(rows, [{ raw_text: '1 onion', name: 'onion' }])
  })

  it('imports parsed lines through import_recipe', async () => {
    const r = await as('service_role', null, async () => {
      const { rows } = await db.query('select import_recipe($1) as r', [
        {
          added_by: ALICE,
          source: { domain: 'parsed-blog.example' },
          recipe: {
            source_url: 'https://parsed-blog.example/soup/',
            title: 'Soup',
          },
          ingredients: [
            {
              line_no: 0,
              raw_text: '3 green onions, sliced',
              name: 'green onions',
              candidates: ['green onions', 'green onion'],
              quantity: 3,
              unit: 'each',
              preparation: 'sliced',
            },
          ],
        },
      ])
      return rows[0].r
    })
    const { rows } = await db.query(
      `select ri.preparation, i.name as ingredient
       from recipe_ingredients ri left join ingredients i on i.id = ri.ingredient_id
       where ri.recipe_id = $1`,
      [r.recipe_id],
    )
    assert.deepEqual(rows, [{ preparation: 'sliced', ingredient: 'scallions' }])
  })

  it('only lets the API replace ingredient lines', async () => {
    const id = await recipe('Locked', [])
    await assert.rejects(
      as('authenticated', ALICE, () =>
        db.query('select set_recipe_ingredients($1, $2)', [id, '[]']),
      ),
      /only callable by the API/,
    )
  })
})

describe('ingredient list (apps/api/data/ingredients.csv)', () => {
  const split = (cell) =>
    cell
      .split('|')
      .map((x) => x.trim())
      .filter(Boolean)
      .sort()
  let rows

  before(async () => {
    const text = await readFile(
      new URL('../../apps/api/data/ingredients.csv', import.meta.url),
      'utf8',
    )
    const [, ...lines] = text.trim().split('\n')
    rows = lines.map((line) => {
      const [name, aisle, contains, may, aliases] = line.split(',')
      return {
        name,
        aisle,
        contains: split(contains),
        may: split(may),
        aliases: split(aliases),
      }
    })
  })

  it('stores every ingredient with the aisle and diet facts in the CSV', async () => {
    const { rows: stored } = await db.query(
      `select name, aisle, contains, may_contain from ingredients where name = any($1)`,
      [rows.map((r) => r.name)],
    )
    const got = new Map(stored.map((r) => [r.name, r]))
    for (const r of rows) {
      const g = got.get(r.name)
      assert.ok(g, `${r.name} missing (does it already exist?)`)
      assert.equal(g.aisle, r.aisle, r.name)
      assert.deepEqual([...g.contains].sort(), r.contains, `${r.name} contains`)
      assert.deepEqual(
        [...g.may_contain].sort(),
        r.may,
        `${r.name} may_contain`,
      )
    }
  })

  it('points every alias at its own ingredient (no clash with older aliases)', async () => {
    for (const r of rows) {
      for (const alias of r.aliases) {
        const { rows: hit } = await db.query(
          `select i.name from ingredient_aliases a join ingredients i on i.id = a.ingredient_id where a.alias = $1`,
          [alias],
        )
        assert.equal(hit[0]?.name, r.name, `alias ${alias}`)
      }
    }
  })

  it('reads typical recipe names as the right ingredient', async () => {
    const cases = [
      [['heavy cream'], 'heavy cream'],
      [['fresh parsley', 'parsley'], 'parsley'],
      [['beef stock'], 'beef broth'],
      [['dried oregano'], 'dried oregano'],
      [['fresh basil', 'basil'], 'basil'],
      [['ground ginger'], 'ground ginger'],
      [['fresh ginger'], 'ginger'],
      [['oat milk'], 'oat milk'],
      [['milk'], 'whole milk'],
    ]
    for (const [candidates, expected] of cases) {
      const { rows: hit } = await db.query(
        'select name from ingredients where id = match_ingredient($1)',
        [candidates],
      )
      assert.equal(hit[0]?.name, expected, candidates.join(' / '))
    }
  })
})

describe('diet labels', () => {
  const line = (n, name, extra = {}) => ({
    line_no: n,
    raw_text: name,
    name,
    candidates: [name],
    ...extra,
  })
  const label = async (title, lines) => {
    const id = await recipe(title, [])
    await as('service_role', null, () =>
      db.query('select set_recipe_ingredients($1, $2)', [
        id,
        JSON.stringify(lines),
      ]),
    )
    return id
  }
  const diets = async (id, source = 'derived') =>
    (
      await db.query(
        'select diet_slug from recipe_diets where recipe_id = $1 and source = $2 order by 1',
        [id, source],
      )
    ).rows.map((r) => r.diet_slug)

  it('labels a recipe with every diet its ingredients clearly fit', async () => {
    const id = await label('Garlic pasta', [
      line(0, 'pasta'),
      line(1, 'garlic'),
      line(2, 'olive oil'),
      line(3, 'parmesan'),
    ])
    const got = await diets(id)
    assert.ok(got.includes('vegetarian'))
    assert.ok(got.includes('egg_free'))
    assert.ok(!got.includes('vegan'), 'parmesan is dairy')
    assert.ok(!got.includes('gluten_free'), 'pasta has gluten')
  })

  it('never calls a recipe vegetarian when a line has meat, fish or gelatin', async () => {
    for (const hidden of [
      'chicken broth',
      'worcestershire sauce',
      'gelatin',
      'anchovies',
    ]) {
      const id = await label(`Soup with ${hidden}`, [
        line(0, 'onion'),
        line(1, hidden),
      ])
      assert.ok(!(await diets(id)).includes('vegetarian'), hidden)
    }
  })

  it('gives no label when it cannot tell', async () => {
    const unknown = await label('Mystery stew', [
      line(0, 'onion'),
      line(1, 'dragonfruit jam'),
    ])
    assert.ok(!(await diets(unknown)).includes('vegetarian'))
  })

  it('labels a recipe that fits depending on brand, naming what to check', async () => {
    // refried beans may contain lard (meat, pork); vegetarian excludes meat, no-pork excludes pork
    const id = await label('Bean burritos', [
      line(0, 'refried beans'),
      line(1, 'onion'),
    ])
    const { rows } = await db.query(
      `select diet_slug, checks from recipe_diets where recipe_id = $1 and source = 'derived'`,
      [id],
    )
    const by = Object.fromEntries(rows.map((r) => [r.diet_slug, r.checks]))
    assert.deepEqual(by.vegetarian, [
      { ingredient: 'refried beans', may_contain: ['meat'] },
    ])
    assert.deepEqual(by.no_pork, [
      { ingredient: 'refried beans', may_contain: ['pork'] },
    ])
    assert.deepEqual(by.gluten_free, [], 'nothing to check for gluten')
  })

  it('only checks lines that have no clearly fitting option', async () => {
    // corn tortillas clearly fit, so the flour tortilla option needs no check
    const id = await label('Tacos', [
      line(0, 'flour tortillas', { option_no: 1 }),
      line(0, 'corn tortillas', { option_no: 2 }),
      line(1, 'refried beans'),
    ])
    const { rows } = await db.query(
      `select checks from recipe_diets where recipe_id = $1 and diet_slug = 'vegetarian'`,
      [id],
    )
    assert.deepEqual(rows[0].checks, [
      { ingredient: 'refried beans', may_contain: ['meat'] },
    ])
  })

  it('counts an alternative that fits, and ignores optional lines', async () => {
    const id = await label('Stir fry', [
      line(0, 'firm tofu'),
      line(1, 'fish sauce', { option_no: 1 }),
      line(1, 'soy sauce', { option_no: 2 }),
      line(2, 'chicken thighs', { is_optional: true }),
    ])
    assert.ok((await diets(id)).includes('vegetarian'))
  })

  it('gives a recipe with no ingredient lines no labels', async () => {
    const id = await label('Empty', [
      { line_no: 0, raw_text: 'For the sauce:' },
    ])
    assert.deepEqual(await diets(id), [])
  })

  it('updates labels when the ingredients change', async () => {
    const id = await label('Changing', [line(0, 'onion')])
    assert.ok((await diets(id)).includes('vegan'))
    await as('service_role', null, () =>
      db.query('select set_recipe_ingredients($1, $2)', [
        id,
        JSON.stringify([line(0, 'onion'), line(1, 'butter')]),
      ]),
    )
    const got = await diets(id)
    assert.ok(!got.includes('vegan'))
    assert.ok(got.includes('vegetarian'))
  })

  it('keeps publisher tags as hints and lets derived labels win', async () => {
    const r = await as('service_role', null, async () => {
      const { rows } = await db.query('select import_recipe($1) as r', [
        {
          added_by: ALICE,
          source: { domain: 'hint-blog.example' },
          recipe: {
            source_url: 'https://hint-blog.example/x/',
            title: 'Claims',
          },
          publisher_diets: ['vegetarian', 'vegan', 'not_a_diet'],
          ingredients: [line(0, 'onion'), line(1, 'butter')],
        },
      ])
      return rows[0].r
    })
    // butter: vegetarian is derived, vegan stays only a publisher claim
    assert.ok((await diets(r.recipe_id)).includes('vegetarian'))
    assert.deepEqual(await diets(r.recipe_id, 'publisher'), ['vegan'])
  })

  it('leaves a reviewer’s manual label alone', async () => {
    const id = await recipe('Reviewed', [])
    await db.query(
      `insert into recipe_diets (recipe_id, diet_slug, source) values ($1, 'vegetarian', 'manual')`,
      [id],
    )
    await as('service_role', null, () =>
      db.query('select set_recipe_ingredients($1, $2)', [
        id,
        JSON.stringify([line(0, 'onion')]),
      ]),
    )
    const { rows } = await db.query(
      `select source from recipe_diets where recipe_id = $1 and diet_slug = 'vegetarian'`,
      [id],
    )
    assert.deepEqual(rows, [{ source: 'manual' }])
  })

  it('only lets the API refresh labels', async () => {
    const id = await recipe('Locked labels', [])
    await assert.rejects(
      as('authenticated', ALICE, () =>
        db.query('select refresh_recipe_diets($1)', [id]),
      ),
      /only callable by the API/,
    )
  })
})

describe('hand-typed recipes', () => {
  const save = (p) =>
    as('service_role', null, async () => {
      const { rows } = await db.query('select save_manual_recipe($1) as r', [p])
      return rows[0].r
    })
  const mine = (extra = {}) => ({
    added_by: ALICE,
    recipe: {
      title: 'Grandma’s lentil soup',
      servings: 4,
      total_minutes: 45,
      instructions: ['Soften the onion.', 'Simmer everything.'],
      source_note: 'Grandma',
    },
    cuisines: ['middle_eastern', 'not_a_cuisine'],
    ingredients: [
      {
        line_no: 0,
        raw_text: '1 cup red lentils',
        name: 'red lentils',
        candidates: ['red lentils', 'lentils'],
        quantity: 1,
        unit: 'cup',
      },
      {
        line_no: 1,
        raw_text: '1 onion',
        name: 'onion',
        candidates: ['onion'],
        quantity: 1,
        unit: 'each',
      },
    ],
    ...extra,
  })

  it('stores everything the user typed, privately, and saves it for them', async () => {
    const r = await save(mine())
    assert.equal(r.created, true)
    const { rows } = await db.query(
      `select title, instructions, source_note, source_url, visibility, status, added_by,
              (select count(*)::int from recipe_ingredients where recipe_id = r.id) as lines,
              (select array_agg(cuisine_slug) from recipe_cuisines where recipe_id = r.id) as cuisines,
              exists (select 1 from recipe_diets where recipe_id = r.id and diet_slug = 'vegan') as vegan,
              exists (select 1 from user_saved_recipes where recipe_id = r.id and user_id = $2) as saved
       from recipes r where r.id = $1`,
      [r.recipe_id, ALICE],
    )
    assert.deepEqual(rows[0], {
      title: 'Grandma’s lentil soup',
      instructions: ['Soften the onion.', 'Simmer everything.'],
      source_note: 'Grandma',
      source_url: null,
      visibility: 'private',
      status: 'active',
      added_by: ALICE,
      lines: 2,
      cuisines: ['middle_eastern'],
      vegan: true,
      saved: true,
    })
    const seen = await as('authenticated', BOB, async () => {
      const { rows } = await db.query(
        'select count(*)::int as n from recipes where id = $1',
        [r.recipe_id],
      )
      return rows[0].n
    })
    assert.equal(seen, 0, 'private to its author')
  })

  it('lets the author edit it, with labels updated', async () => {
    const { recipe_id } = await save(mine())
    const r = await save(
      mine({
        recipe_id,
        recipe: { title: 'Lentil soup with butter' },
        ingredients: [
          {
            line_no: 0,
            raw_text: '2 tbsp butter',
            name: 'butter',
            candidates: ['butter'],
          },
        ],
      }),
    )
    assert.deepEqual([r.recipe_id, r.created], [recipe_id, false])
    const { rows } = await db.query(
      `select title, instructions,
              exists (select 1 from recipe_diets where recipe_id = $1 and diet_slug = 'vegan') as vegan
       from recipes where id = $1`,
      [recipe_id],
    )
    assert.deepEqual(rows[0], {
      title: 'Lentil soup with butter',
      instructions: null,
      vegan: false,
    })
  })

  it('refuses to edit someone else’s recipe or an imported one', async () => {
    const { recipe_id } = await save(mine())
    await assert.rejects(
      save(mine({ recipe_id, added_by: BOB })),
      /no such recipe of yours/,
    )
    const imported = await as('service_role', null, async () => {
      const { rows } = await db.query('select import_recipe($1) as r', [
        {
          added_by: ALICE,
          source: { domain: 'edit-blog.example' },
          recipe: {
            source_url: 'https://edit-blog.example/x/',
            title: 'Imported',
          },
        },
      ])
      return rows[0].r
    })
    await assert.rejects(
      save(mine({ recipe_id: imported.recipe_id })),
      /no such recipe of yours/,
    )
  })

  it('requires a title and the API', async () => {
    await assert.rejects(
      save(mine({ recipe: { title: '  ' } })),
      /title are required/,
    )
    await assert.rejects(
      as('authenticated', ALICE, () =>
        db.query('select save_manual_recipe($1)', [mine()]),
      ),
      /only callable by the API/,
    )
  })
})

describe('meal planner', () => {
  const DAVE = '00000000-0000-0000-0000-00000000000d'
  const MONDAY = '2026-10-12'
  let soup, alicesSecret, peanutNoodles

  before(async () => {
    await db.query('insert into auth.users (id) values ($1)', [DAVE])
    const lentils = await ingredient('red lentils')
    const peanuts = await ingredient('peanut butter', ['peanut'])
    soup = await recipe('Planner soup', [[lentils]])
    await db.query('update recipes set servings = 4 where id = $1', [soup])
    await db.query(
      `update recipe_ingredients set quantity = 2, unit = 'cup' where recipe_id = $1`,
      [soup],
    )
    peanutNoodles = await recipe('Planner peanut noodles', [[peanuts]])
    alicesSecret = await recipe('Alice planner secret', [[lentils]], {
      visibility: 'private',
      addedBy: ALICE,
    })
  })

  const asDave = (sql, params) =>
    as('authenticated', DAVE, async () => (await db.query(sql, params)).rows)

  it('adds recipes to a week, creating the plan once', async () => {
    await asDave('select add_to_meal_plan($1, $2, 2)', [MONDAY, soup])
    await asDave('select add_to_meal_plan($1, $2, 0.5, $3)', [
      MONDAY,
      soup,
      '2026-10-14',
    ])
    const rows = await asDave(
      `select e.scale::float as scale, e.planned_for::text, e.position
       from meal_plan_entries e join meal_plans p on p.id = e.meal_plan_id
       where p.week_start = $1 order by e.position`,
      [MONDAY],
    )
    assert.deepEqual(rows, [
      { scale: 2, planned_for: null, position: 0 },
      { scale: 0.5, planned_for: '2026-10-14', position: 1 },
    ])
    const plans = await asDave('select count(*)::int as n from meal_plans')
    assert.equal(plans[0].n, 1)
  })

  it('only plans weeks that start on Monday, and days inside the week', async () => {
    await assert.rejects(
      asDave('select add_to_meal_plan($1, $2, 2)', ['2026-10-13', soup]),
      /meal_plans_week_starts_monday/,
    )
    await assert.rejects(
      asDave('select add_to_meal_plan($1, $2, 2, $3)', [
        MONDAY,
        soup,
        '2026-10-20',
      ]),
      /not in this week/,
    )
  })

  it("won't plan someone else's private recipe", async () => {
    await assert.rejects(
      asDave('select add_to_meal_plan($1, $2, 2)', [MONDAY, alicesSecret]),
      /row-level security/,
    )
  })

  it('copies a week to another, keeping weekdays', async () => {
    const [{ n }] = await asDave('select copy_meal_plan($1, $2) as n', [
      MONDAY,
      '2026-10-19',
    ])
    assert.equal(n, 2)
    const days = await asDave(
      `select e.planned_for::text as day from meal_plan_entries e
       join meal_plans p on p.id = e.meal_plan_id
       where p.week_start = '2026-10-19' order by e.position`,
    )
    assert.deepEqual(
      days.map((d) => d.day),
      [null, '2026-10-21'],
    )
    const [{ none }] = await asDave('select copy_meal_plan($1, $2) as none', [
      '2026-01-05',
      '2026-10-26',
    ])
    assert.equal(none, 0, 'nothing to copy from an empty week')
  })

  it("tells the user how recipes fit what they've ruled out", async () => {
    await db.query(
      `insert into profiles (user_id, allergens) values ($1, '{peanut}')
       on conflict (user_id) do update set allergens = excluded.allergens`,
      [DAVE],
    )
    const rows = await asDave(
      'select recipe_id, fit from my_recipe_fits($1) order by fit',
      [[soup, peanutNoodles, alicesSecret]],
    )
    assert.deepEqual(rows, [
      { recipe_id: peanutNoodles, fit: 'excluded' },
      { recipe_id: soup, fit: 'fits' },
    ])
  })

  it('gives the API what it needs to price a week, and only the API', async () => {
    const lentils = await ingredient('red lentils')
    await db.query(
      `insert into prices (source, ingredient_id, price_cents, quantity, unit, user_id)
       values ('seed', $1, 300, 1, 'lb', null), ('user', $1, 250, 1, 'lb', $2),
              ('user', $1, 1, 1, 'lb', $3)`,
      [lentils, DAVE, ALICE],
    )
    await db.query(
      `update profiles set weekly_budget_cents = 8000 where user_id = $1`,
      [DAVE],
    )
    const r = await as('service_role', null, async () => {
      const { rows } = await db.query('select plan_cost_inputs($1, $2) as r', [
        DAVE,
        MONDAY,
      ])
      return rows[0].r
    })
    assert.equal(r.budget_cents, 8000)
    assert.equal(r.entries.length, 2)
    assert.deepEqual(r.entries[0].lines, [
      {
        line_no: 0,
        option_no: 1,
        ingredient_id: lentils,
        quantity: 2,
        unit: 'cup',
        raw_text: 'line',
        name: null,
      },
    ])
    assert.equal(r.entries[0].scale, 2)
    assert.ok(r.ingredients[lentils])
    assert.deepEqual(r.prices.map((p) => p.price_cents).sort(), [250, 300])
    await assert.rejects(
      asDave('select plan_cost_inputs($1, $2)', [DAVE, MONDAY]),
      /only callable by the API/,
    )
  })

  it('brings recipes the user might add, but not ones they cannot see', async () => {
    const r = await as('service_role', null, async () => {
      const { rows } = await db.query(
        'select plan_cost_inputs($1, $2, $3) as r',
        [DAVE, MONDAY, [peanutNoodles, alicesSecret]],
      )
      return rows[0].r
    })
    const candidates = r.entries.filter((e) => e.candidate)
    assert.deepEqual(
      candidates.map((e) => [e.id, e.recipe_id, e.scale]),
      [[`candidate-${peanutNoodles}`, peanutNoodles, 1]],
    )
    assert.equal(r.entries.filter((e) => !e.candidate).length, 2)
  })

  it('brings ingredients of items added to the list by hand (TYL-146)', async () => {
    const bread = await ingredient('whole wheat bread')
    const loaf = await ingredient('bread loaf')
    await db.query(
      'update ingredients set buy_as = $1, buy_ratio = 1 where id = $2',
      [bread, loaf],
    )
    await db.query(
      `insert into prices (source, ingredient_id, price_cents, quantity, unit)
       values ('seed', $1, 349, 1, 'each')`,
      [bread],
    )
    const r = await as('service_role', null, async () => {
      const { rows } = await db.query(
        'select plan_cost_inputs($1, $2, $3, $4) as r',
        [DAVE, MONDAY, [], [loaf]],
      )
      return rows[0].r
    })
    // What it's bought as comes too.
    assert.ok(r.ingredients[loaf])
    assert.equal(r.ingredients[bread].name, 'whole wheat bread')
    assert.ok(r.prices.some((p) => p.ingredient_id === bread))
    // Not an entry: the plan's own cost is unchanged.
    assert.equal(r.entries.length, 2)
    await assert.rejects(
      asDave('select plan_cost_inputs($1, $2, $3, $4)', [
        DAVE,
        MONDAY,
        [],
        [bread],
      ]),
      /only callable by the API/,
    )
    await db.query(
      'update ingredients set buy_as = null, buy_ratio = null where id = $1',
      [loaf],
    )
  })

  it('keeps one own price per ingredient and store, private to the user (TYL-34)', async () => {
    const tofu = await ingredient('tofu')
    const { rows: stores } = await db.query(
      `insert into stores (chain_slug, name) values ('aldi', 'Co-op') returning id`,
    )
    const coop = stores[0].id
    await asDave('select set_my_price($1, $2, 299, 14, $3)', [tofu, coop, 'oz'])
    await asDave('select set_my_price($1, $2, 249, 14, $3)', [tofu, coop, 'oz'])
    await asDave('select set_my_price($1, null, 279, 14, $2)', [tofu, 'oz'])
    const mine = await asDave(
      `select price_cents, store_id from prices
       where source = 'user' and ingredient_id = $1 order by price_cents`,
      [tofu],
    )
    assert.deepEqual(mine, [
      { price_cents: 249, store_id: coop },
      { price_cents: 279, store_id: null },
    ])
    const seenByAlice = await as('authenticated', ALICE, async () => {
      const { rows } = await db.query(
        `select 1 from prices
         where source = 'user' and ingredient_id = $1 and user_id = $2`,
        [tofu, DAVE],
      )
      return rows
    })
    assert.equal(seenByAlice.length, 0)
    await as('authenticated', ALICE, () =>
      db.query('select clear_my_price($1, $2)', [tofu, coop]),
    )
    // Back to the usual price at the co-op: the price for anywhere applied
    // there too, so it goes as well.
    await asDave('select clear_my_price($1, $2)', [tofu, coop])
    const left = await asDave(
      `select price_cents from prices where source = 'user' and ingredient_id = $1`,
      [tofu],
    )
    assert.deepEqual(left, [])
    // Clearing the price for anywhere leaves a store's own.
    await asDave('select set_my_price($1, $2, 249, 14, $3)', [tofu, coop, 'oz'])
    await asDave('select set_my_price($1, null, 279, 14, $2)', [tofu, 'oz'])
    await asDave('select clear_my_price($1, null)', [tofu])
    const kept = await asDave(
      `select price_cents from prices where source = 'user' and ingredient_id = $1`,
      [tofu],
    )
    assert.deepEqual(kept, [{ price_cents: 249 }])
    await assert.rejects(
      asDave('select set_my_price($1, null, 100, 1, $2)', [tofu, 'handful']),
      /unknown unit/,
    )
    await assert.rejects(
      asDave('select set_my_price($1, null, -1, 1, $2)', [tofu, 'oz']),
      /check/,
    )
  })
})

describe('buying: packages, recipe sizes and the pantry', () => {
  it('says how every ingredient is bought', async () => {
    const { rows } = await db.query(
      `select count(*)::int as missing from ingredients where sold_by is null`,
    )
    // Rows added by earlier tests have no packaging; every seeded one does.
    const seeded = await db.query(
      `select count(*)::int as n from ingredients
       where sold_by is null and name in ('salt', 'eggs', 'carrots', 'lentils')`,
    )
    assert.equal(seeded.rows[0].n, 0)
    assert.ok(rows[0].missing < 20)
    const { rows: eggs } = await db.query(
      `select sold_by, package_quantity::int as qty, package_unit, pantry_staple
       from ingredients where name in ('eggs', 'carrots', 'salt') order by name`,
    )
    assert.deepEqual(eggs, [
      { sold_by: 'loose', qty: null, package_unit: null, pantry_staple: false },
      {
        sold_by: 'package',
        qty: 12,
        package_unit: 'each',
        pantry_staple: false,
      },
      { sold_by: 'package', qty: 26, package_unit: 'oz', pantry_staple: true },
    ])
  })

  it('needs a size for packaged ingredients only', async () => {
    await assert.rejects(
      db.query(
        `insert into ingredients (name, sold_by) values ('test package', 'package')`,
      ),
      /ingredients_package_size/,
    )
    await assert.rejects(
      db.query(
        `insert into ingredients (name, sold_by, package_quantity, package_unit)
         values ('test loose', 'loose', 1, 'lb')`,
      ),
      /ingredients_package_size/,
    )
  })

  it('plans recipes at half, full or double size only', async () => {
    const r = await recipe('Sized soup', [[await ingredient('red lentils')]])
    await db.query('insert into auth.users (id) values ($1)', [
      '00000000-0000-0000-0000-0000000000e1',
    ])
    await assert.rejects(
      as('authenticated', '00000000-0000-0000-0000-0000000000e1', () =>
        db.query("select add_to_meal_plan('2026-10-12', $1, 3)", [r]),
      ),
      /scale_check/,
    )
  })

  it('keeps each pantry private to its user', async () => {
    const salt = (
      await db.query("select id from ingredients where name = 'salt'")
    ).rows[0].id
    await as('authenticated', ALICE, () =>
      db.query(
        "insert into user_pantry (user_id, ingredient_id, status) values ($1, $2, 'out')",
        [ALICE, salt],
      ),
    )
    const seen = await as('authenticated', BOB, async () => {
      const { rows } = await db.query(
        'select count(*)::int as n from user_pantry',
      )
      return rows[0].n
    })
    assert.equal(seen, 0)
    await assert.rejects(
      as('authenticated', BOB, () =>
        db.query(
          "insert into user_pantry (user_id, ingredient_id, status) values ($1, $2, 'have')",
          [ALICE, salt],
        ),
      ),
      /row-level security/,
    )
  })

  it("gives the API every option, the user's rules and their choices (TYL-98)", async () => {
    const USER = '00000000-0000-0000-0000-0000000000e3'
    await db.query('insert into auth.users (id) values ($1)', [USER])
    const almond = await ingredient('almond milk', ['tree_nut'])
    const milk = await ingredient('milk', ['dairy'])
    const r = await recipe('Porridge', [[almond, milk]])
    await as('authenticated', USER, async () => {
      await db.query("select add_to_meal_plan('2026-10-12', $1, 1)", [r])
      await db.query(
        "insert into user_diets (user_id, diet_slug) values ($1, 'vegan')",
        [USER],
      )
      await db.query(
        'insert into user_disliked_ingredients (user_id, ingredient_id) values ($1, $2)',
        [USER, almond],
      )
      // The user saves their choice on their own plan, merged with others.
      await db.query("select set_plan_choice('2026-10-12', 'x,y', $1)", [
        almond,
      ])
      await db.query("select set_plan_choice('2026-10-12', $1, $2)", [
        [almond, milk].sort().join(','),
        milk,
      ])
    })
    const inputs = await as('service_role', null, async () => {
      const { rows } = await db.query(
        "select plan_cost_inputs($1, '2026-10-12') as r",
        [USER],
      )
      return rows[0].r
    })
    assert.deepEqual(
      inputs.entries[0].lines.map((l) => [l.option_no, l.ingredient_id]),
      [
        [1, almond],
        [2, milk],
      ],
    )
    assert.ok(inputs.rules.excludes.includes('dairy'))
    assert.deepEqual(inputs.rules.allergens, [])
    assert.ok(inputs.ingredients[milk].contains.includes('dairy'))
    assert.equal(inputs.ingredients[almond].disliked, true)
    assert.deepEqual(inputs.choices, {
      'x,y': almond,
      [[almond, milk].sort().join(',')]: milk,
    })
    // Only for a plan of their own, and not for anyone signed out.
    await assert.rejects(
      as('authenticated', ALICE, () =>
        db.query("select set_plan_choice('2026-10-12', 'x,y', $1)", [milk]),
      ),
      /No plan for that week/,
    )
    await assert.rejects(
      as('anon', null, () =>
        db.query("select set_plan_choice('2026-10-12', 'x,y', $1)", [milk]),
      ),
      /permission denied/,
    )
    // Choices are a map, and another user can't change them.
    await assert.rejects(
      as('authenticated', USER, () =>
        db.query("update meal_plans set choices = '[]' where user_id = $1", [
          USER,
        ]),
      ),
      /meal_plans_choices_object/,
    )
    const { rowCount } = await as('authenticated', ALICE, () =>
      db.query("update meal_plans set choices = '{}' where user_id = $1", [
        USER,
      ]),
    )
    assert.equal(rowCount, 0)
  })

  it('gives the API how ingredients are bought and what the pantry says', async () => {
    const USER = '00000000-0000-0000-0000-0000000000e2'
    await db.query('insert into auth.users (id) values ($1)', [USER])
    const salt = (
      await db.query("select id from ingredients where name = 'salt'")
    ).rows[0].id
    const r = await recipe('Salted water', [[salt]])
    await as('authenticated', USER, async () => {
      await db.query("select add_to_meal_plan('2026-10-12', $1, 2)", [r])
      await db.query(
        "insert into user_pantry (user_id, ingredient_id, status) values ($1, $2, 'out')",
        [USER, salt],
      )
    })
    const inputs = await as('service_role', null, async () => {
      const { rows } = await db.query(
        "select plan_cost_inputs($1, '2026-10-12') as r",
        [USER],
      )
      return rows[0].r
    })
    assert.equal(inputs.entries[0].scale, 2)
    assert.deepEqual(inputs.ingredients[salt], {
      name: 'salt',
      aisle: 'spices',
      grams_per_cup: inputs.ingredients[salt].grams_per_cup,
      grams_per_each: null,
      sold_by: 'package',
      package_quantity: 26,
      package_unit: 'oz',
      pantry_staple: true,
      pantry: 'out',
      units: {},
      buy_as: null,
      buy_ratio: null,
      contains: [],
      may_contain: [],
      disliked: false,
    })
  })
})

describe('ingredient weights and the everyday list (TYL-60)', () => {
  const one = async (name) =>
    (
      await db.query(
        `select grams_per_cup::float as cup, grams_per_each::float as each,
                sold_by, package_quantity::float as qty, package_unit, contains, may_contain
         from ingredients where name = $1`,
        [name],
      )
    ).rows[0]

  it('fills in cup and item weights from USDA data', async () => {
    assert.equal((await one('heavy cream')).cup, 238)
    assert.equal((await one('carrots')).each, 61)
    assert.equal((await one('tomatillos')).each, 34)
    assert.equal(
      (await one('mixed greens')).each,
      null,
      'one "mixed green" is meaningless',
    )
  })

  it('keeps weights that were set by hand', async () => {
    // onion: 150 g each in the baseline migration; USDA says 110 for a medium one.
    assert.deepEqual(
      [(await one('onion')).cup, (await one('onion')).each],
      [160, 150],
    )
    assert.equal((await one('eggs')).each, 50)
  })

  it('adds everyday ingredients with packaging and diet categories', async () => {
    assert.deepEqual(await one('tortellini'), {
      cup: null,
      each: null,
      sold_by: 'package',
      qty: 9,
      package_unit: 'oz',
      contains: ['gluten', 'egg', 'dairy'],
      may_contain: ['animal_rennet'],
    })
    assert.equal((await one('lard')).contains.includes('pork'), true)
    assert.deepEqual((await one('hummus')).contains, ['sesame'])
    const { rows } = await db.query(
      `select count(*)::int as n from ingredients i
       where i.name in ('jicama', 'gouda', 'halibut', 'wasabi', 'cream of tartar')
         and i.sold_by is not null`,
    )
    // halibut was an alias then; it's an ingredient of its own since round 4.
    assert.equal(rows[0].n, 5)
  })
})

describe('openly licensed sources (TYL-45)', () => {
  const importAs = (p) =>
    as('service_role', null, async () => {
      const { rows } = await db.query('select import_recipe($1) as r', [p])
      return rows[0].r
    })
  const publish = (sourceId) =>
    as('service_role', null, async () => {
      const { rows } = await db.query(
        'select publish_licensed_recipes($1) as n',
        [sourceId],
      )
      return rows[0].n
    })

  it('records the Wikibooks Cookbook with its license', async () => {
    const { rows } = await db.query(
      `select name, content_rights, crawl_enabled, license_name, license_url, attribution
       from recipe_sources where domain = 'en.wikibooks.org'`,
    )
    assert.deepEqual(rows[0], {
      name: 'Wikibooks Cookbook',
      content_rights: 'licensed',
      crawl_enabled: false,
      license_name: 'CC BY-SA 4.0',
      license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
      attribution: 'Wikibooks contributors',
    })
  })

  it('stores steps, then publishes recipes with ingredients and steps', async () => {
    const recipe = (title, steps) => ({
      source: { domain: 'en.wikibooks.org', name: 'Wikibooks Cookbook' },
      recipe: {
        source_url: `https://en.wikibooks.org/wiki/Cookbook:${title}`,
        title,
        instructions: steps,
      },
      ingredients: [
        {
          line_no: 0,
          raw_text: '1 cup red lentils',
          name: 'red lentils',
          candidates: ['red lentils'],
        },
      ],
    })
    const good = await importAs(recipe('Dal_Test', ['Simmer the lentils.']))
    const noSteps = await importAs(recipe('No_Steps_Test', []))
    const before = await as(
      'anon',
      null,
      async () =>
        (
          await db.query(
            'select count(*)::int as n from recipes where id = $1',
            [good.recipe_id],
          )
        ).rows[0].n,
    )
    assert.equal(before, 0, 'not public until published')

    const { rows: src } = await db.query(
      "select id from recipe_sources where domain = 'en.wikibooks.org'",
    )
    assert.equal(await publish(src[0].id), 1)
    const seen = await as('anon', null, async () => {
      const { rows } = await db.query(
        'select id, instructions from recipes where id = any($1)',
        [[good.recipe_id, noSteps.recipe_id]],
      )
      return rows
    })
    assert.deepEqual(seen, [
      { id: good.recipe_id, instructions: ['Simmer the lentils.'] },
    ])
  })

  it('refuses link-only sources, and anyone but the API', async () => {
    await db.query(
      `insert into recipe_sources (name, domain) values ('A blog', 'licensed-test-blog.example')`,
    )
    const { rows } = await db.query(
      "select id from recipe_sources where domain = 'licensed-test-blog.example'",
    )
    await assert.rejects(publish(rows[0].id), /can't be published/)
    await assert.rejects(
      as('authenticated', ALICE, () =>
        db.query('select publish_licensed_recipes($1)', [rows[0].id]),
      ),
      /only callable by the API/,
    )
  })
})

describe('saving recipes from the browser', () => {
  const save = (user, id) =>
    as('authenticated', user, () =>
      db.query(
        'insert into user_saved_recipes (user_id, recipe_id) values ($1, $2)',
        [user, id],
      ),
    )

  it('saves public recipes and the user’s own', async () => {
    await save(BOB, await recipe('Saved public test', []))
    await save(
      ALICE,
      await recipe('Saved own test', [], {
        visibility: 'private',
        addedBy: ALICE,
      }),
    )
  })

  it('won’t save, and so can’t reveal, someone else’s private recipe', async () => {
    // Alice's private copy of a page from a site that blocks Sous.
    const secret = await recipe('Alice browser copy test', [], {
      visibility: 'private',
      addedBy: ALICE,
      url: 'https://blocked.example/alice-secret/',
    })
    await assert.rejects(save(BOB, secret), /row-level security/)
    const seen = await as('authenticated', BOB, async () => {
      const { rows } = await db.query(
        'select count(*)::int as n from recipes where id = $1',
        [secret],
      )
      return rows[0].n
    })
    assert.equal(seen, 0)
  })

  it('still lets the importer save fetched recipes awaiting review', async () => {
    const r = await as('service_role', null, async () => {
      const { rows } = await db.query('select import_recipe($1) as r', [
        {
          added_by: BOB,
          source: { domain: 'review-blog.example' },
          recipe: {
            source_url: 'https://review-blog.example/x/',
            title: 'Pending',
          },
        },
      ])
      return rows[0].r
    })
    const seen = await as('authenticated', BOB, async () => {
      const { rows } = await db.query(
        'select count(*)::int as n from recipes where id = $1',
        [r.recipe_id],
      )
      return rows[0].n
    })
    assert.equal(seen, 1, 'readable through the user’s own saved row')
  })
})

describe('measurement equivalencies (TYL-79)', () => {
  const unitsOf = async (name) =>
    Object.fromEntries(
      (
        await db.query(
          `select u.unit, u.grams::float as grams from ingredient_units u
           join ingredients i on i.id = u.ingredient_id where i.name = $1`,
          [name],
        )
      ).rows.map((r) => [r.unit, r.grams]),
    )

  it('knows units that belong to one ingredient', async () => {
    const garlic = await unitsOf('garlic')
    assert.equal(garlic.clove, 3)
    assert.equal(garlic.head, 50)
    assert.equal((await unitsOf('butter')).stick, 113)
    assert.equal((await unitsOf('white bread')).slice, 29)
    const { rows } = await db.query(
      "select grams_per_each::float as each from ingredients where name = 'garlic'",
    )
    assert.equal(rows[0].each, 50, 'one garlic is a head')
  })

  it('sells herbs and scallions by the bunch', async () => {
    const { rows } = await db.query(
      `select name, package_quantity::float as qty, package_unit from ingredients
       where name in ('cilantro', 'scallions', 'celery') order by name`,
    )
    assert.deepEqual(
      rows.map((r) => [r.name, r.qty, r.package_unit]),
      [
        ['celery', 1, 'bunch'],
        ['cilantro', 1, 'bunch'],
        ['scallions', 1, 'bunch'],
      ],
    )
  })

  it('gives the API each ingredient’s units for pricing', async () => {
    const USER = '00000000-0000-0000-0000-0000000000f1'
    await db.query('insert into auth.users (id) values ($1)', [USER])
    const garlic = (
      await db.query("select id from ingredients where name = 'garlic'")
    ).rows[0].id
    const r = await recipe('Garlic test', [[garlic]])
    await as('authenticated', USER, () =>
      db.query("select add_to_meal_plan('2026-10-12', $1, 1)", [r]),
    )
    const inputs = await as(
      'service_role',
      null,
      async () =>
        (
          await db.query("select plan_cost_inputs($1, '2026-10-12') as r", [
            USER,
          ])
        ).rows[0].r,
    )
    assert.equal(inputs.ingredients[garlic].units.clove, 3)
  })

  it('is readable by anyone, like other catalog data', async () => {
    const n = await as(
      'anon',
      null,
      async () =>
        (await db.query('select count(*)::int as n from ingredient_units'))
          .rows[0].n,
    )
    assert.ok(n > 100)
  })
})

describe('bulk import', () => {
  const page = (slug, title) => ({
    source: { domain: 'bulk-test.example' },
    recipe: { source_url: `https://bulk-test.example/${slug}/`, title },
  })

  it('saves a batch and reports the ones that fail', async () => {
    const result = await as('service_role', null, async () => {
      const { rows } = await db.query('select import_recipes($1) as r', [
        JSON.stringify([
          page('a', 'Bulk A'),
          page('b', null),
          page('c', 'Bulk C'),
        ]),
      ])
      return rows[0].r
    })
    assert.equal(result.saved, 2)
    assert.equal(result.failed.length, 1)
    assert.equal(result.failed[0].source_url, 'https://bulk-test.example/b/')
    const { rows } = await db.query(
      "select count(*)::int as n from recipes where source_url like 'https://bulk-test.example/%'",
    )
    assert.equal(rows[0].n, 2)
  })

  it('records each catalog recipe’s courses', async () => {
    await as('service_role', null, () =>
      db.query('select import_recipes($1)', [
        JSON.stringify([
          { ...page('d', 'Bulk D'), courses: ['dessert', 'not-a-course'] },
        ]),
      ]),
    )
    const { rows } = await db.query(
      "select courses from recipes where source_url = 'https://bulk-test.example/d/'",
    )
    assert.deepEqual(rows[0].courses, ['dessert'])
  })

  it('is only for the API, and only for reasonable batches', async () => {
    await assert.rejects(
      as('authenticated', ALICE, () =>
        db.query('select import_recipes($1)', [JSON.stringify([])]),
      ),
      /only callable by the API/,
    )
    await assert.rejects(
      as('service_role', null, () =>
        db.query('select import_recipes($1)', [
          JSON.stringify(
            Array.from({ length: 201 }, (_, i) => page(`x${i}`, 'X')),
          ),
        ]),
      ),
      /at most 200/,
    )
  })
})

describe('find: search by intent, ranked for the user (Find)', () => {
  const VEG = '00000000-0000-0000-0000-0000000000a7'
  const ids = {}
  const ing = async (name) =>
    (await db.query('select id from ingredients where name = $1', [name]))
      .rows[0].id

  // A public recipe with real amounts: [name, quantity, unit].
  async function dish(title, lines, extra = {}) {
    const { rows } = await db.query(
      `insert into recipes (title, source_url, status, visibility, total_minutes)
       values ($1, $2, 'active', 'public', $3) returning id`,
      [
        title,
        `https://find-test.example/${encodeURIComponent(title)}`,
        extra.minutes ?? null,
      ],
    )
    const id = rows[0].id
    for (const [n, [name, qty, unit]] of lines.entries()) {
      await db.query(
        `insert into recipe_ingredients (recipe_id, line_no, raw_text, ingredient_id, quantity, unit)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          id,
          n,
          `${qty} ${unit} ${name}`,
          name ? await ing(name) : null,
          qty,
          unit,
        ],
      )
    }
    await db.query('select refresh_recipe_diets($1)', [id])
    for (const c of extra.cuisines ?? []) {
      await db.query(
        'insert into recipe_cuisines (recipe_id, cuisine_slug) values ($1, $2)',
        [id, c],
      )
    }
    return id
  }

  const search = (q, user = VEG, limit = 20) =>
    as(
      'authenticated',
      user,
      async () =>
        (await db.query('select * from search_recipes($1, $2)', [q, limit]))
          .rows,
    )

  before(async () => {
    await db.query('insert into auth.users (id) values ($1)', [VEG])
    await db.query(
      "insert into user_diets (user_id, diet_slug) values ($1, 'vegetarian')",
      [VEG],
    )
    ids.frittata = await dish('Find Frittata', [
      ['eggs', 8, 'each'],
      ['cheddar cheese', 0.5, 'cup'],
    ])
    ids.cake = await dish(
      'Find Sponge Cake',
      [
        ['eggs', 2, 'each'],
        ['all-purpose flour', 2, 'cup'],
        ['sugar', 1.5, 'cup'],
      ],
      { minutes: 60 },
    )
    ids.chickenEggs = await dish('Find Chicken and Egg Rice', [
      ['chicken', 1, 'lb'],
      ['eggs', 2, 'each'],
    ])
    ids.mystery = await dish('Find Mystery Egg Pie', [
      ['eggs', 4, 'each'],
      [null, 1, 'cup'],
    ])
    ids.dal = await dish('Find Quick Dal', [['lentils', 1, 'cup']], {
      minutes: 25,
      cuisines: ['indian'],
    })
  })

  it('weighs each ingredient line', async () => {
    const { rows } = await db.query(
      'select grams::float from recipe_ingredients where recipe_id = $1 order by line_no',
      [ids.frittata],
    )
    assert.equal(rows[0].grams, 400) // 8 eggs × 50 g
    assert.ok(rows[1].grams > 50)
  })

  it('finds what features the ingredient, not just what mentions it', async () => {
    const titles = (await search('eggs')).map((r) => r.title)
    assert.deepEqual(
      titles.filter((t) => t.startsWith('Find ')),
      // The chicken dish fits with a swap (TYL-77): after what fits.
      [
        'Find Frittata',
        'Find Sponge Cake',
        'Find Chicken and Egg Rice',
        'Find Mystery Egg Pie',
      ],
    )
  })

  it("marks recipes that break the user's diet, and puts unsure ones last", async () => {
    const rows = await search('eggs')
    // Chicken swaps for tofu (TYL-77): shown, saying so.
    const rice = rows.find((r) => r.title === 'Find Chicken and Egg Rice')
    assert.equal(rice.fit, 'swaps')
    assert.ok(rice.why.includes('fits with 1 swap'))
    const pie = rows.find((r) => r.title === 'Find Mystery Egg Pie')
    assert.equal(pie.fit, 'unknown')
    assert.ok(pie.why.includes('not every ingredient could be checked'))
    // Without rules, the chicken dish is there.
    const anyone = (await search('eggs', ALICE)).map((r) => r.title)
    assert.ok(anyone.includes('Find Chicken and Egg Rice'))
  })

  it('reads cuisines and time from the query', async () => {
    assert.deepEqual(
      (await search('quick indian')).map((r) => r.title),
      ['Find Quick Dal'],
    )
    assert.ok(
      !(await search('under 30 eggs')).some(
        (r) => r.title === 'Find Sponge Cake',
      ),
    )
  })

  it('searches titles with words it does not understand', async () => {
    assert.deepEqual(
      (await search('sponge')).map((r) => r.title),
      ['Find Sponge Cake'],
    )
  })

  it('sinks recipes with ingredients the user dislikes', async () => {
    const USER = '00000000-0000-0000-0000-0000000000a8'
    await db.query('insert into auth.users (id) values ($1)', [USER])
    await db.query(
      'insert into user_disliked_ingredients (user_id, ingredient_id) values ($1, $2)',
      [USER, await ing('cheddar cheese')],
    )
    const titles = (await search('eggs', USER))
      .map((r) => r.title)
      .filter((t) => t.startsWith('Find '))
    assert.equal(titles.at(-1), 'Find Frittata')
  })

  it('filters by course, and sinks sauces unless asked for', async () => {
    const sauce = await dish('Find Egg Sauce', [['eggs', 6, 'each']])
    const breakfast = await dish('Find Breakfast Hash', [
      ['eggs', 2, 'each'],
      ['potatoes', 2, 'each'],
    ])
    await db.query("update recipes set courses = '{sauce}' where id = $1", [
      sauce,
    ])
    await db.query("update recipes set courses = '{breakfast}' where id = $1", [
      breakfast,
    ])
    assert.deepEqual(
      (await search('breakfast eggs')).map((r) => r.title),
      ['Find Breakfast Hash'],
    )
    const eggs = (await search('eggs', ALICE)).map((r) => r.title)
    assert.ok(eggs.indexOf('Find Egg Sauce') > eggs.indexOf('Find Frittata'))
  })

  it('reads the query into parts', async () => {
    const { rows } = await db.query(
      "select * from read_search_query('Quick vegetarian Thai red lentils curry')",
    )
    const q = rows[0]
    assert.equal(q.max_minutes, 30)
    assert.deepEqual(q.diet_slugs, ['vegetarian'])
    assert.deepEqual(q.cuisine_slugs, ['thai'])
    assert.equal(q.ingredient_ids.length, 1)
    assert.equal(q.rest, 'curry')
    const { rows: d } = await db.query(
      "select course_slugs from read_search_query('easy desserts')",
    )
    assert.deepEqual(d[0].course_slugs, ['dessert'])
  })
})

describe('bought as (TYL-61)', () => {
  it('buys egg yolks as eggs, and lemon juice as lemons', async () => {
    const { rows } = await db.query(
      `select i.name, s.name as buy_as, i.buy_ratio::float as ratio from ingredients i
       join ingredients s on s.id = i.buy_as order by i.name`,
    )
    assert.deepEqual(
      rows.map((r) => [r.name, r.buy_as]),
      [
        ['egg whites', 'eggs'],
        ['egg yolks', 'eggs'],
        ['lemon juice', 'lemons'],
        ['lime juice', 'lime'],
      ],
    )
  })

  it('gives the API what yolks are bought as, with its prices', async () => {
    const USER = '00000000-0000-0000-0000-0000000000b1'
    await db.query('insert into auth.users (id) values ($1)', [USER])
    const yolks = (
      await db.query("select id from ingredients where name = 'egg yolks'")
    ).rows[0].id
    const eggs = (
      await db.query("select id from ingredients where name = 'eggs'")
    ).rows[0].id
    const r = await recipe('Yolk test custard', [[yolks]])
    await as('authenticated', USER, () =>
      db.query("select add_to_meal_plan('2026-10-12', $1, 1)", [r]),
    )
    const inputs = await as(
      'service_role',
      null,
      async () =>
        (
          await db.query("select plan_cost_inputs($1, '2026-10-12') as r", [
            USER,
          ])
        ).rows[0].r,
    )
    assert.equal(inputs.ingredients[yolks].buy_as, eggs)
    assert.ok(inputs.ingredients[eggs], 'eggs come along')
    assert.ok(
      inputs.prices.some((p) => p.ingredient_id === eggs),
      'with their prices',
    )
  })

  it("can't be bought as itself", async () => {
    await assert.rejects(
      db.query(
        "update ingredients set buy_as = id, buy_ratio = 1 where name = 'eggs'",
      ),
      /ingredients_buy_as/,
    )
  })
})

describe('Kroger product matches (TYL-80)', () => {
  it('seeds the Asheville Harris Teeter', async () => {
    const { rows } = await db.query(
      "select chain_slug from stores where external_location_id = '09700348'",
    )
    assert.deepEqual(rows, [{ chain_slug: 'harris_teeter' }])
  })

  it('keeps one product id per ingredient and store, for the API only', async () => {
    const store = (
      await db.query(
        "select id from stores where external_location_id = '09700348'",
      )
    ).rows[0].id
    const eggs = (
      await db.query("select id from ingredients where name = 'eggs'")
    ).rows[0].id
    await as('service_role', null, () =>
      db.query(
        `insert into kroger_product_matches (ingredient_id, store_id, product_id)
         values ($1, $2, '0007203663220')`,
        [eggs, store],
      ),
    )
    await assert.rejects(
      db.query(
        `insert into kroger_product_matches (ingredient_id, store_id, product_id)
         values ($1, $2, '0007203663218')`,
        [eggs, store],
      ),
      /duplicate key/,
    )
    await assert.rejects(
      db.query(
        `update kroger_product_matches set product_id = 'Large Eggs' where ingredient_id = $1`,
        [eggs],
      ),
      /product_id_check/,
    )
    const seen = await as(
      'authenticated',
      '00000000-0000-0000-0000-0000000000b2',
      () => db.query('select * from kroger_product_matches'),
    )
    assert.equal(seen.rows.length, 0)
  })
})

describe('ponzu and powdered milk (TYL-83)', () => {
  it('knows ponzu may contain fish, and dry milk is powdered milk', async () => {
    const { rows } = await db.query(
      `select i.name, i.contains, i.may_contain from ingredients i
       where i.id = match_ingredient(array['ponzu'])
          or i.id = match_ingredient(array['nonfat dry milk'])
          or i.id = match_ingredient(array['whole wheat pastry flour'])
       order by i.name`,
    )
    assert.deepEqual(
      rows.map((r) => [r.name, r.contains, r.may_contain]),
      [
        ['ponzu sauce', ['soy', 'gluten'], ['fish']],
        ['powdered milk', ['dairy'], []],
        ['whole wheat flour', ['gluten'], []],
      ],
    )
  })
})

describe('croutons, crostini and non-dairy milk (TYL-83)', () => {
  it('matches serving breads and non-dairy milk, keeping what they may contain', async () => {
    const { rows } = await db.query(
      `select i.name, i.contains, i.may_contain from ingredients i
       where i.id = match_ingredient(array['croutons'])
          or i.id = match_ingredient(array['crostini'])
          or i.id = match_ingredient(array['plant-based milk'])
          or i.id = match_ingredient(array['pita wedges'])
       order by i.name`,
    )
    assert.deepEqual(
      rows.map((r) => [r.name, r.contains, r.may_contain]),
      [
        ['crostini', ['gluten'], []],
        ['croutons', ['gluten'], ['dairy', 'egg']],
        ['non-dairy milk', [], ['tree_nut', 'soy', 'gluten']],
        ['pita bread', ['gluten'], []],
      ],
    )
  })

  it('says how croutons, crostini and non-dairy milk are bought', async () => {
    const { rows } = await db.query(
      `select name, sold_by, package_quantity::float as qty, package_unit, pantry_staple
       from ingredients
       where name in ('crostini', 'croutons', 'non-dairy milk')
       order by name`,
    )
    assert.deepEqual(rows, [
      {
        name: 'crostini',
        sold_by: 'package',
        qty: 6,
        package_unit: 'oz',
        pantry_staple: false,
      },
      {
        name: 'croutons',
        sold_by: 'package',
        qty: 5,
        package_unit: 'oz',
        pantry_staple: false,
      },
      {
        name: 'non-dairy milk',
        sold_by: 'package',
        qty: 64,
        package_unit: 'fl_oz',
        pantry_staple: false,
      },
    ])
  })
})

describe('bunch prices (TYL-84)', () => {
  it('prices scallions and cilantro per bunch, by weight', async () => {
    const { rows } = await db.query(
      `select i.name, p.price_cents, p.quantity::float as quantity, p.unit
       from prices p join ingredients i on i.id = p.ingredient_id
       where p.source = 'seed' and i.name in ('scallions', 'cilantro')
       order by i.name`,
    )
    assert.deepEqual(rows, [
      { name: 'cilantro', price_cents: 100, quantity: 60, unit: 'g' },
      { name: 'scallions', price_cents: 100, quantity: 100, unit: 'g' },
    ])
  })
})

describe('recipe tags (TYL-81)', () => {
  it('lets users tag their own saved recipes, privately', async () => {
    const r = await recipe('Tagged soup', [])
    await db.query(
      'insert into user_saved_recipes (user_id, recipe_id) values ($1, $2), ($3, $2)',
      [ALICE, r, BOB],
    )
    await as('authenticated', ALICE, () =>
      db.query(
        `update user_saved_recipes set tags = '{weeknight,For guests}' where recipe_id = $1`,
        [r],
      ),
    )
    // Bob's update can't reach Alice's row, and he sees only his own tags.
    const bobSees = await as('authenticated', BOB, async () => {
      await db.query(
        `update user_saved_recipes set tags = '{mine}' where user_id = $1`,
        [ALICE],
      )
      const { rows } = await db.query(
        'select user_id, tags from user_saved_recipes where recipe_id = $1',
        [r],
      )
      return rows
    })
    assert.deepEqual(bobSees, [{ user_id: BOB, tags: [] }])
    const { rows } = await db.query(
      'select tags from user_saved_recipes where user_id = $1 and recipe_id = $2',
      [ALICE, r],
    )
    assert.deepEqual(rows[0].tags, ['weeknight', 'For guests'])
  })

  it('rejects blank, padded, overlong and repeated tags', async () => {
    const r = await recipe('Badly tagged soup', [])
    await db.query(
      'insert into user_saved_recipes (user_id, recipe_id) values ($1, $2)',
      [ALICE, r],
    )
    for (const tags of [
      [''],
      [' weeknight'],
      ['x'.repeat(31)],
      ['Weeknight', 'weeknight'],
      Array.from({ length: 21 }, (_, i) => `tag ${i}`),
    ]) {
      await assert.rejects(
        db.query(
          'update user_saved_recipes set tags = $1 where user_id = $2 and recipe_id = $3',
          [tags, ALICE, r],
        ),
        /user_saved_recipes_tags_valid/,
      )
    }
  })
})

describe('package estimates (TYL-61)', () => {
  it('prices every ingredient in the estimates file', async () => {
    // With baselines that's every ingredient; production is checked after
    // applying, since other tests here change prices.
    const csv = await readFile(
      new URL('../../apps/api/data/package_estimates.csv', import.meta.url),
      'utf8',
    )
    const names = csv
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => line.split(',')[0])
    const { rows } = await db.query(
      `select v.name from unnest($1::text[]) as v(name)
       where not exists (
         select 1 from prices p join ingredients i on i.id = p.ingredient_id
         where lower(i.name) = v.name and p.source = 'seed'
       )`,
      [names],
    )
    assert.equal(names.length, 688)
    assert.deepEqual(rows, [])
  })

  it('prices a package, or a pound of what is sold loose', async () => {
    const { rows } = await db.query(
      `select i.name, p.price_cents, p.quantity::float as quantity, p.unit
       from prices p join ingredients i on i.id = p.ingredient_id
       where p.source = 'seed' and i.name in ('margarine', 'chicken')
       order by i.name`,
    )
    assert.deepEqual(rows, [
      { name: 'chicken', price_cents: 350, quantity: 1, unit: 'lb' },
      { name: 'margarine', price_cents: 300, quantity: 16, unit: 'oz' },
    ])
  })
})

describe('more public baselines (TYL-61)', () => {
  it('prices more ingredients from BLS and USDA, ahead of hand estimates', async () => {
    const { rows } = await db.query(
      `select i.name, array_agg(p.source order by p.source) as sources
       from prices p join ingredients i on i.id = p.ingredient_id
       where i.name in ('coffee', 'clementines', 'orange juice')
       group by i.name order by i.name`,
    )
    assert.deepEqual(rows, [
      { name: 'clementines', sources: ['baseline_usda', 'seed'] },
      { name: 'coffee', sources: ['baseline_bls', 'seed'] },
      { name: 'orange juice', sources: ['baseline_usda', 'seed'] },
    ])
  })
})

describe('estimates apply to any week', () => {
  it('gives hand estimates no start date', async () => {
    const { rows } = await db.query(
      `select count(*)::int as n from prices
       where source = 'seed' and region = 'asheville' and valid_from = date '2026-10-13'`,
    )
    assert.equal(rows[0].n, 0)
  })
})

describe('your store and your account (TYL-19, TYL-74)', () => {
  const ERIN = '00000000-0000-0000-0000-0000000000e1'
  const FRAN = '00000000-0000-0000-0000-0000000000f1'
  const asErin = (sql, params) =>
    as('authenticated', ERIN, async () => (await db.query(sql, params)).rows)

  before(async () => {
    await db.query(
      'insert into auth.users (id) values ($1), ($2) on conflict do nothing',
      [ERIN, FRAN],
    )
  })

  it('keeps the chosen store as the one primary store, only through the API', async () => {
    const choose = (location, name) =>
      as('service_role', null, async () => {
        const { rows } = await db.query(
          `select set_my_store($1, 'kroger', $2, '3901 Holland Rd', '23452', $3) as id`,
          [ERIN, name, location],
        )
        return rows[0].id
      })
    // Nobody can claim a store's location id ahead of time.
    await assert.rejects(
      asErin(
        `insert into stores (chain_slug, name, external_location_id, created_by)
         values ('kroger', 'Mine now', '02900540', $1)`,
        [ERIN],
      ),
      /row-level security/,
    )
    const holland = await choose(
      '02900540',
      'Kroger Marketplace - Holland Road',
    )
    const again = await choose('02900540', 'Renamed by someone')
    assert.equal(again, holland, 'the same store is reused, unchanged')
    const republic = await choose('02900533', 'Kroger - Republic Road')
    const { rows } = await db.query(
      `select s.name, us.is_primary from user_stores us join stores s on s.id = us.store_id
       where us.user_id = $1 order by s.name`,
      [ERIN],
    )
    assert.deepEqual(rows, [
      { name: 'Kroger - Republic Road', is_primary: true },
      { name: 'Kroger Marketplace - Holland Road', is_primary: false },
    ])
    assert.ok(republic)
    await assert.rejects(
      asErin(`select set_my_store($1, 'kroger', 'x', 'x', null, '1')`, [ERIN]),
      /only callable by the API/,
    )
  })

  it('exports only the signed-in user’s own data', async () => {
    await db.query(
      `insert into profiles (user_id, household_size) values ($1, 3), ($2, 5)`,
      [ERIN, FRAN],
    )
    const soup = await recipe('Erin’s exported soup', [])
    await db.query(
      `insert into user_saved_recipes (user_id, recipe_id, tags) values ($1, $2, '{weeknight}')`,
      [ERIN, soup],
    )
    const [{ data }] = await asErin('select export_my_data() as data')
    assert.equal(data.profile.household_size, 3)
    assert.deepEqual(
      data.saved_recipes.map((r) => [r.title, r.tags]),
      [['Erin’s exported soup', ['weeknight']]],
    )
    assert.deepEqual(
      data.stores.map((s) => s.primary),
      [true, false],
    )
  })

  it('deletes the account and every row about the user', async () => {
    const own = await recipe('Fran’s own stew', [], {
      url: null,
      visibility: 'private',
      addedBy: FRAN,
    })
    await db.query('update recipes set source_url = null where id = $1', [own])
    const imported = await recipe('A blog soup Fran imported', [], {
      addedBy: FRAN,
    })
    await db.query(
      'insert into user_saved_recipes (user_id, recipe_id) values ($1, $2), ($1, $3)',
      [FRAN, own, imported],
    )
    await as('authenticated', FRAN, async () => {
      await db.query('select add_to_meal_plan($1, $2, 1)', ['2026-10-12', own])
      await db.query(
        "insert into cooked_meals (recipe_id, rating, note) values ($1, 'love', 'more salt')",
        [own],
      )
      await db.query('select delete_my_account()')
    })
    const { rows: tables } = await db.query(
      `select table_name from information_schema.columns
       where table_schema = 'public' and column_name = 'user_id'`,
    )
    for (const { table_name } of tables) {
      const { rows } = await db.query(
        `select count(*)::int as n from public.${table_name} where user_id = $1`,
        [FRAN],
      )
      assert.equal(rows[0].n, 0, `${table_name} still has Fran's rows`)
    }
    const { rows: recipes } = await db.query(
      'select title, added_by from recipes where id = any($1) order by title',
      [[own, imported]],
    )
    assert.deepEqual(recipes, [
      { title: 'A blog soup Fran imported', added_by: null },
    ])
    const { rows: users } = await db.query(
      'select 1 from auth.users where id = $1',
      [FRAN],
    )
    assert.equal(users.length, 0)
  })

  it('will not delete anything without a signed-in user', async () => {
    await assert.rejects(
      as('authenticated', null, () => db.query('select delete_my_account()')),
      /not signed in/,
    )
  })
})

describe('sweet corn by the cup', () => {
  it('knows what a cup of corn kernels weighs', async () => {
    const { rows } = await db.query(
      `select grams_per_cup::float as g from ingredients where name = 'sweet corn kernels'`,
    )
    assert.deepEqual(rows, [{ g: 145 }])
    const [{ grams }] = (
      await db.query(
        `select public.line_grams(i.id, 2, 'cup')::float as grams
         from ingredients i where i.name = 'sweet corn kernels'`,
      )
    ).rows
    assert.equal(grams, 290)
  })
})

describe('shopping list (TYL-18)', () => {
  const GRACE = '00000000-0000-0000-0000-0000000000a7'
  const asGrace = (sql, params) =>
    as('authenticated', GRACE, async () => (await db.query(sql, params)).rows)
  const WEEK = '2026-10-12'
  let eggs, rice, milk, salt

  before(async () => {
    await db.query(
      'insert into auth.users (id) values ($1) on conflict do nothing',
      [GRACE],
    )
    eggs = await ingredient('eggs')
    rice = await ingredient('white rice')
    milk = await ingredient('whole milk')
    salt = await ingredient('salt')
  })

  const item = (id, name, amount, aisle = 'pantry') => ({
    ingredient_id: id,
    name,
    amount,
    aisle,
  })
  const sync = (items) =>
    asGrace('select sync_shopping_list($1, $2) as id', [
      WEEK,
      JSON.stringify(items),
    ])
  const rows = () =>
    asGrace(
      `select name, amount, is_manual, edited, removed, checked_at is not null as checked
       from shopping_list_items order by name`,
    )

  it('fills the week’s list from the plan, once per week', async () => {
    const [{ id }] = await sync([
      item(eggs, 'eggs', '12', 'dairy_eggs'),
      item(rice, 'white rice', '2 lb'),
      item(milk, 'whole milk', '1 gal', 'dairy_eggs'),
    ])
    const [{ id: again }] = await sync([item(eggs, 'eggs', '12', 'dairy_eggs')])
    assert.equal(again, id)
    const [{ n }] = await asGrace(
      'select count(*)::int as n from shopping_lists where week_start = $1',
      [WEEK],
    )
    assert.equal(n, 1)
  })

  it('keeps what the user did when the plan changes', async () => {
    await sync([
      item(eggs, 'eggs', '12', 'dairy_eggs'),
      item(rice, 'white rice', '2 lb'),
      item(milk, 'whole milk', '1 gal', 'dairy_eggs'),
    ])
    const [{ id: list }] = await asGrace(
      'select id from shopping_lists where week_start = $1',
      [WEEK],
    )
    // Rice is bought; milk's amount is changed by hand; eggs are taken off;
    // paper towels are added.
    await asGrace(
      `update shopping_list_items set checked_at = now() where ingredient_id = $1`,
      [rice],
    )
    await asGrace(
      `update shopping_list_items set amount = 'half gallon', edited = true
       where ingredient_id = $1`,
      [milk],
    )
    await asGrace(
      `update shopping_list_items set removed = true where ingredient_id = $1`,
      [eggs],
    )
    await asGrace(
      `insert into shopping_list_items (shopping_list_id, name, amount, is_manual)
       values ($1, 'paper towels', '1 pack', true)`,
      [list],
    )
    // A size picked for a typed item is a store product id, nothing else
    // (TYL-142).
    await asGrace(
      `update shopping_list_items set product_id = '0007203663218' where name = 'paper towels'`,
    )
    await assert.rejects(
      asGrace(
        `update shopping_list_items set product_id = '18 ct' where name = 'paper towels'`,
      ),
      /product_id/,
    )
    // The plan now needs 18 eggs and salt, and no rice or milk.
    await sync([
      item(eggs, 'eggs', '18', 'dairy_eggs'),
      item(salt, 'salt', '26 oz', 'spices'),
    ])
    assert.deepEqual(await rows(), [
      // Taken off, so it stays off (with the plan's new amount).
      {
        name: 'eggs',
        amount: '18',
        is_manual: false,
        edited: false,
        removed: true,
        checked: false,
      },
      {
        name: 'paper towels',
        amount: '1 pack',
        is_manual: true,
        edited: false,
        removed: false,
        checked: false,
      },
      {
        name: 'salt',
        amount: '26 oz',
        is_manual: false,
        edited: false,
        removed: false,
        checked: false,
      },
      // Bought and edited items stay even though the plan dropped them.
      {
        name: 'white rice',
        amount: '2 lb',
        is_manual: false,
        edited: false,
        removed: false,
        checked: true,
      },
      {
        name: 'whole milk',
        amount: 'half gallon',
        is_manual: false,
        edited: true,
        removed: false,
        checked: false,
      },
    ])
  })

  it('keeps an item taken off off, even if the plan drops it and needs it again', async () => {
    await sync([
      item(eggs, 'eggs', '18', 'dairy_eggs'),
      item(salt, 'salt', '26 oz', 'spices'),
    ])
    await sync([item(salt, 'salt', '26 oz', 'spices')])
    await sync([
      item(eggs, 'eggs', '6', 'dairy_eggs'),
      item(salt, 'salt', '26 oz', 'spices'),
    ])
    const [eggRow] = await asGrace(
      `select removed from shopping_list_items where ingredient_id = $1`,
      [eggs],
    )
    assert.deepEqual(eggRow, { removed: true })
  })

  it('is private, and only for Mondays', async () => {
    const seen = await as('authenticated', ALICE, async () => {
      const { rows } = await db.query(
        'select 1 from shopping_list_items i join shopping_lists l on l.id = i.shopping_list_id where l.user_id = $1',
        [GRACE],
      )
      return rows
    })
    assert.equal(seen.length, 0)
    await assert.rejects(
      asGrace('select sync_shopping_list($1, $2)', ['2026-10-13', '[]']),
      /weeks start on Monday/,
    )
    await assert.rejects(
      as('authenticated', null, () =>
        db.query('select sync_shopping_list($1, $2)', [WEEK, '[]']),
      ),
      /not signed in/,
    )
  })
})

describe('photo reads (TYL-52)', () => {
  const HAL = '00000000-0000-0000-0000-0000000000b8'
  const IVY = '00000000-0000-0000-0000-0000000000b9'
  before(async () => {
    await db.query(
      'insert into auth.users (id) values ($1), ($2) on conflict do nothing',
      [HAL, IVY],
    )
  })
  const read = (user, pages, monthCap = 10, dayCap = 5) =>
    as('service_role', null, async () => {
      const { rows } = await db.query(
        'select record_photo_read($1, $2, $3, $4) as ok',
        [user, pages, monthCap, dayCap],
      )
      return rows[0].ok
    })

  it('counts pages, and stops at the daily and monthly limits', async () => {
    assert.equal(await read(HAL, 4), true)
    assert.equal(await read(HAL, 2), false, 'Hal would pass 5 pages today')
    assert.equal(await read(HAL, 1), true)
    assert.equal(await read(IVY, 4), true)
    // 9 of 10 pages read this month: Ivy's 2 more would pass it.
    assert.equal(await read(IVY, 2), false)
    const { rows } = await db.query(
      'select user_id, sum(pages)::int as pages from photo_reads group by user_id order by 1',
    )
    assert.deepEqual(rows, [
      { user_id: HAL, pages: 5 },
      { user_id: IVY, pages: 4 },
    ])
  })

  it('is for the API only, and private', async () => {
    await assert.rejects(
      as('authenticated', HAL, () =>
        db.query('select record_photo_read($1, 1, 10, 5)', [HAL]),
      ),
      /only callable by the API/,
    )
    const seen = await as('authenticated', HAL, async () => {
      const { rows } = await db.query('select * from photo_reads')
      return rows
    })
    assert.equal(seen.length, 0)
  })
})

describe('feedback', () => {
  const JO = '00000000-0000-0000-0000-0000000000c1'
  const KAI = '00000000-0000-0000-0000-0000000000c2'
  before(async () => {
    await db.query(
      'insert into auth.users (id) values ($1), ($2) on conflict do nothing',
      [JO, KAI],
    )
  })
  const send = (user, message, owner = user) =>
    as('authenticated', user, () =>
      db.query(
        'insert into feedback (user_id, message, page) values ($1, $2, $3)',
        [owner, message, '/plan'],
      ),
    )
  const mine = (user) =>
    as('authenticated', user, async () => {
      const { rows } = await db.query('select message from feedback')
      return rows.map((r) => r.message)
    })

  it('takes a message from the signed-in user, private to them', async () => {
    await send(JO, 'The list is great')
    assert.deepEqual(await mine(JO), ['The list is great'])
    assert.deepEqual(await mine(KAI), [])
    const [{ data }] = await as('authenticated', JO, async () => {
      const { rows } = await db.query('select export_my_data() as data')
      return rows
    })
    assert.deepEqual(
      data.feedback.map((f) => [f.message, f.page]),
      [['The list is great', '/plan']],
    )
    assert.deepEqual(data.shopping_lists, [])
    await assert.rejects(send(KAI, 'As Jo', JO), /row-level security/)
    await assert.rejects(send(KAI, '   '), /check constraint/)
  })

  it('can’t be changed or deleted, and stops at 20 a day', async () => {
    await as('authenticated', JO, async () => {
      await db.query(`update feedback set message = 'changed'`)
      await db.query('delete from feedback')
    })
    assert.deepEqual(await mine(JO), ['The list is great'])
    for (let i = 0; i < 19; i++) await send(KAI, `note ${i}`)
    await send(KAI, 'the 20th')
    await assert.rejects(send(KAI, 'the 21st'), /too much feedback today/)
  })
})

describe('bug reports', () => {
  const LEE = '00000000-0000-0000-0000-0000000000c3'
  before(async () => {
    await db.query(
      'insert into auth.users (id) values ($1) on conflict do nothing',
      [LEE],
    )
  })

  it('takes a problem with its device and replay, but not a Linear link', async () => {
    const [row] = await as('authenticated', LEE, async () => {
      const { rows } = await db.query(
        `insert into feedback (message, kind, device, replay_url, linear_url)
         values ('List is blank', 'problem', 'iPhone Safari 18',
                 'https://us.posthog.com/replay/abc', 'https://linear.app/fake')
         returning kind, device, replay_url, linear_url`,
      )
      return rows
    })
    assert.deepEqual(row, {
      kind: 'problem',
      device: 'iPhone Safari 18',
      replay_url: 'https://us.posthog.com/replay/abc',
      linear_url: null,
    })
    await assert.rejects(
      as('authenticated', LEE, () =>
        db.query(`insert into feedback (message, kind) values ('x', 'rant')`),
      ),
      /check constraint/,
    )
    await assert.rejects(
      as('authenticated', LEE, () =>
        db.query(
          `insert into feedback (message, replay_url) values ('x', 'https://evil.example/')`,
        ),
      ),
      /check constraint/,
    )
  })
})

describe('cooked meals (TYL-68)', () => {
  const COOK = '00000000-0000-0000-0000-0000000000d1'
  const OTHER = '00000000-0000-0000-0000-0000000000d2'

  it('keeps what a user cooked, private to them, once per plan entry', async () => {
    await db.query('insert into auth.users (id) values ($1), ($2)', [
      COOK,
      OTHER,
    ])
    const soup = await recipe('Cooked soup', [])
    const secret = await recipe('Someone’s secret', [], {
      visibility: 'private',
      addedBy: OTHER,
    })
    const entry = await as('authenticated', COOK, async () => {
      await db.query("select add_to_meal_plan('2026-10-12', $1, 2)", [soup])
      const { rows } = await db.query(
        'select id from meal_plan_entries where recipe_id = $1',
        [soup],
      )
      await db.query(
        `insert into cooked_meals (recipe_id, plan_entry_id, cooked_on, scale, rating, note)
         values ($1, $2, '2026-10-12', 2, 'up', 'less salt')`,
        [soup, rows[0].id],
      )
      return rows[0].id
    })
    // Counted once per plan entry.
    await assert.rejects(
      as('authenticated', COOK, () =>
        db.query(
          'insert into cooked_meals (recipe_id, plan_entry_id) values ($1, $2)',
          [soup, entry],
        ),
      ),
      /cooked_meals_entry/,
    )
    // Not a recipe they can't see, and only the ratings Sous knows.
    await assert.rejects(
      as('authenticated', COOK, () =>
        db.query('insert into cooked_meals (recipe_id) values ($1)', [secret]),
      ),
      /row-level security/,
    )
    await assert.rejects(
      as('authenticated', COOK, () =>
        db.query(
          "insert into cooked_meals (recipe_id, rating) values ($1, 'meh')",
          [soup],
        ),
      ),
      /check constraint/,
    )
    // Nor another user's plan entry: they can't claim it.
    const otherSoup = await recipe('Other’s soup', [])
    const otherEntry = await as('authenticated', OTHER, async () => {
      await db.query("select add_to_meal_plan('2026-10-12', $1, 1)", [
        otherSoup,
      ])
      const { rows } = await db.query(
        'select id from meal_plan_entries where recipe_id = $1',
        [otherSoup],
      )
      return rows[0].id
    })
    await assert.rejects(
      as('authenticated', COOK, () =>
        db.query(
          'insert into cooked_meals (recipe_id, plan_entry_id) values ($1, $2)',
          [otherSoup, otherEntry],
        ),
      ),
      /row-level security/,
    )
    // A meal moves to another week whole, and only the user's own.
    const moved = await as('authenticated', COOK, async () => {
      await db.query(
        "select add_to_meal_plan('2026-10-12', $1, 0.5, null, 'lunch')",
        [soup],
      )
      const { rows: e } = await db.query(
        'select id from meal_plan_entries where recipe_id = $1 and scale = 0.5',
        [soup],
      )
      await db.query("select move_plan_entry($1, '2026-10-19')", [e[0].id])
      const { rows } = await db.query(
        `select mp.week_start::text as week, e.scale::float as scale, e.meal
         from meal_plan_entries e join meal_plans mp on mp.id = e.meal_plan_id
         where e.recipe_id = $1 order by mp.week_start, e.scale`,
        [soup],
      )
      return rows
    })
    assert.deepEqual(moved, [
      { week: '2026-10-12', scale: 2, meal: null },
      { week: '2026-10-19', scale: 0.5, meal: 'lunch' },
    ])
    await assert.rejects(
      as('authenticated', COOK, () =>
        db.query("select move_plan_entry($1, '2026-10-19')", [otherEntry]),
      ),
      /No such plan entry/,
    )
    // Nobody else sees it.
    const { rows: seen } = await as('authenticated', OTHER, () =>
      db.query('select * from cooked_meals'),
    )
    assert.equal(seen.length, 0)
    // It's in their export.
    const { rows } = await as('authenticated', COOK, () =>
      db.query('select export_my_data() as d'),
    )
    assert.deepEqual(rows[0].d.cooked, [
      {
        recipe: 'Cooked soup',
        cooked_on: '2026-10-12',
        scale: 2,
        rating: 'up',
        note: 'less salt',
      },
    ])
  })
})

describe('favorite recipes (TYL-66)', () => {
  const FAN = '00000000-0000-0000-0000-0000000000d3'

  it('keeps favorites and how often, private to the user', async () => {
    await db.query('insert into auth.users (id) values ($1)', [FAN])
    const stew = await recipe('Favorite stew', [])
    const hidden = await recipe('Hidden', [], {
      visibility: 'private',
      addedBy: ALICE,
    })
    await as('authenticated', FAN, () =>
      db.query(
        "insert into user_favorite_recipes (recipe_id, frequency) values ($1, 'weekly')",
        [stew],
      ),
    )
    await assert.rejects(
      as('authenticated', FAN, () =>
        db.query('insert into user_favorite_recipes (recipe_id) values ($1)', [
          hidden,
        ]),
      ),
      /row-level security/,
    )
    await assert.rejects(
      as('authenticated', FAN, () =>
        db.query(
          "update user_favorite_recipes set frequency = 'daily' where recipe_id = $1",
          [stew],
        ),
      ),
      /check constraint/,
    )
    const { rows: seen } = await as('authenticated', BOB, () =>
      db.query('select * from user_favorite_recipes'),
    )
    assert.equal(seen.length, 0)
    const { rows } = await as('authenticated', FAN, () =>
      db.query('select export_my_data() as d'),
    )
    assert.deepEqual(rows[0].d.favorite_recipes, [
      { recipe: 'Favorite stew', how_often: 'weekly' },
    ])
    assert.deepEqual(rows[0].d.cooked, [])
  })
})

describe('weights round 3 (TYL-60)', () => {
  it('fills weights USDA gives, and a hand weight for one wins', async () => {
    const { rows } = await db.query(
      `select name, grams_per_cup::float as cup, grams_per_each::float as each
       from ingredients where name in
         ('white wine', 'bouillon cubes', 'habanero peppers', 'croissants')
       order by name`,
    )
    assert.deepEqual(rows, [
      { name: 'bouillon cubes', cup: 124.8, each: 3.6 },
      { name: 'croissants', cup: null, each: 57 },
      // USDA's nearest is a 45 g chili; one habanero is about 9 g.
      { name: 'habanero peppers', cup: 150, each: 9 },
      { name: 'white wine', cup: 235.2, each: null },
    ])
    const { rows: units } = await db.query(
      `select i.name, u.unit, u.grams::float as grams, u.source
       from ingredient_units u join ingredients i on i.id = u.ingredient_id
       where (i.name, u.unit) in (('cheese', 'slice'), ('sweet corn kernels', 'ear'))
       order by i.name`,
    )
    assert.equal(units.length, 2)
    assert.ok(units.every((u) => u.grams > 0 && u.source === 'usda'))
  })
})

describe('plan draft pool (TYL-65)', () => {
  const DRAFTER = '00000000-0000-0000-0000-0000000000d4'

  it('gives the API the user’s saved recipes with fit, rhythm and history', async () => {
    await db.query('insert into auth.users (id) values ($1)', [DRAFTER])
    const pork = await ingredient('pork', ['meat', 'pork'])
    const fresh = await recipe('Draft fresh', [])
    const had = await recipe('Draft had', [])
    const porky = await recipe('Draft porky', [[pork]])
    const unsaved = await recipe('Draft unsaved', [])
    await db.query(
      `insert into user_saved_recipes (user_id, recipe_id)
       values ($1, $2), ($1, $3), ($1, $4)`,
      [DRAFTER, fresh, had, porky],
    )
    await db.query(
      "insert into profiles (user_id, avoid_categories) values ($1, '{pork}') on conflict (user_id) do update set avoid_categories = '{pork}'",
      [DRAFTER],
    )
    await as('authenticated', DRAFTER, async () => {
      await db.query(
        "insert into user_favorite_recipes (recipe_id, frequency) values ($1, 'weekly')",
        [fresh],
      )
      // Planned two weeks back, cooked last week.
      await db.query("select add_to_meal_plan('2026-10-05', $1, 1)", [had])
      await db.query(
        "insert into cooked_meals (recipe_id, cooked_on) values ($1, '2026-10-14')",
        [had],
      )
    })
    const pool = await as('service_role', null, async () => {
      const { rows } = await db.query(
        "select plan_draft_pool($1, '2026-10-19') as p",
        [DRAFTER],
      )
      return rows[0].p.candidates
    })
    const byTitle = Object.fromEntries(pool.map((c) => [c.title, c]))
    assert.deepEqual(Object.keys(byTitle).sort(), [
      'Draft fresh',
      'Draft had',
      'Draft porky',
    ])
    assert.equal(byTitle['Draft fresh'].favorite, 'weekly')
    assert.equal(byTitle['Draft fresh'].weeks_ago, null)
    assert.equal(byTitle['Draft had'].weeks_ago, 1)
    assert.equal(byTitle['Draft porky'].fit, 'excluded')
    assert.equal(byTitle['Draft fresh'].fit, 'fits')
    assert.equal(unsaved in byTitle, false)
    await assert.rejects(
      as('authenticated', DRAFTER, () =>
        db.query("select plan_draft_pool($1, '2026-10-19')", [DRAFTER]),
      ),
      /permission denied|only callable/,
    )
    // The week's entries say which meal they are, for counting dinners.
    await as('authenticated', DRAFTER, () =>
      db.query("select add_to_meal_plan('2026-10-19', $1, 1, null, 'lunch')", [
        fresh,
      ]),
    )
    const inputs = await as('service_role', null, async () => {
      const { rows } = await db.query(
        "select plan_cost_inputs($1, '2026-10-19') as r",
        [DRAFTER],
      )
      return rows[0].r
    })
    assert.deepEqual(
      inputs.entries.map((e) => e.meal),
      ['lunch'],
    )
  })
})

describe('seasons (TYL-70)', () => {
  const NC = '00000000-0000-0000-0000-0000000000d5'
  const OHIO = '00000000-0000-0000-0000-0000000000d6'

  it('reads a user’s seasons from their state’s chart, else the national guide', async () => {
    await db.query('insert into auth.users (id) values ($1), ($2)', [NC, OHIO])
    await db.query(
      `insert into profiles (user_id, home_zip) values ($1, '28801'), ($2, '43215')
       on conflict (user_id) do update set home_zip = excluded.home_zip`,
      [NC, OHIO],
    )
    const seasons = async (user) => {
      const { rows } = await as('authenticated', user, () =>
        db.query('select my_seasons() as s'),
      )
      return Object.fromEntries(rows[0].s.map((x) => [x.name, x.months]))
    }
    const nc = await seasons(NC)
    const ohio = await seasons(OHIO)
    // NC's chart: strawberries April to June; the national guide: spring and summer.
    assert.deepEqual(nc.strawberries, [4, 5, 6])
    assert.deepEqual(ohio.strawberries, [3, 4, 5, 6, 7, 8])
    // Not on NC's chart: the national months stand in.
    assert.deepEqual(nc['butternut squash'], ohio['butternut squash'])
  })

  it('tells the draft which produce is in season the week planned', async () => {
    const strawberries = (
      await db.query("select id from ingredients where name = 'strawberries'")
    ).rows[0].id
    const basil = (
      await db.query("select id from ingredients where name = 'basil'")
    ).rows[0].id
    const shortcake = await recipe('Seasonal shortcake', [
      [strawberries],
      [basil],
    ])
    await db.query(
      'insert into user_saved_recipes (user_id, recipe_id) values ($1, $2)',
      [NC, shortcake],
    )
    const pool = async (week) => {
      const { rows } = await as('service_role', null, () =>
        db.query('select plan_draft_pool($1, $2) as p', [NC, week]),
      )
      return rows[0].p
    }
    const may = await pool('2026-05-11')
    const mayCake = may.candidates.find((c) => c.title === 'Seasonal shortcake')
    // Basil is in season all year: not news, not counted either way.
    assert.deepEqual(mayCake.in_season, ['strawberries'])
    assert.equal(mayCake.out_of_season, 0)
    const nov = (await pool('2026-11-09')).candidates.find(
      (c) => c.title === 'Seasonal shortcake',
    )
    assert.deepEqual(nov.in_season, [])
    assert.equal(nov.out_of_season, 1)
    assert.equal(may.cook_with_seasons, false)
  })
})

describe('pantry: staples and on hand (TYL-133 to TYL-137)', () => {
  const PAT = '00000000-0000-0000-0000-0000000000a1'
  const SAM = '00000000-0000-0000-0000-0000000000a2'
  const asPat = (sql, params) =>
    as('authenticated', PAT, async () => (await db.query(sql, params)).rows)
  const id = async (name) =>
    (await db.query('select id from ingredients where name = $1', [name]))
      .rows[0].id
  // Monday of this week: out staples go on lists of weeks that aren't over.
  const monday = (() => {
    const d = new Date()
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
    return d.toISOString().slice(0, 10)
  })()

  before(async () => {
    await db.query('insert into auth.users (id) values ($1), ($2)', [PAT, SAM])
  })

  it('moves what was marked before: catalog staples stay staples, anything else is on hand', async () => {
    // A database as it was before the pantry migration, with rows in it.
    const old = new PGlite()
    await old.exec(SUPABASE_STUB)
    const files = (await readdir(migrationsDir))
      .filter((f) => f.endsWith('.sql'))
      .sort()
    const at = files.indexOf('20261022030000_pantry.sql')
    for (const file of files.slice(0, at))
      await old.exec(await readFile(new URL(file, migrationsDir), 'utf8'))
    await old.exec(`insert into auth.users (id) values ('${PAT}')`)
    await old.query(
      `insert into user_pantry (user_id, ingredient_id, status)
       select $1, id, case name when 'cumin seeds' then 'out' else 'have' end
       from ingredients where name in ('salt', 'cumin seeds', 'eggs')`,
      [PAT],
    )
    for (const file of files.slice(at))
      await old.exec(await readFile(new URL(file, migrationsDir), 'utf8'))
    const { rows } = await old.query(
      `select i.name, up.kind, up.status from user_pantry up
       join ingredients i on i.id = up.ingredient_id order by i.name`,
    )
    assert.deepEqual(
      rows.map((r) => [r.name, r.kind, r.status]),
      [
        ['cumin seeds', 'staple', 'out'],
        ['eggs', 'on_hand', 'have'],
        ['salt', 'staple', 'have'],
      ],
    )
    await old.close()
  })

  it('keeps on-hand entries "have", and each user’s pantry to themselves', async () => {
    const spinach = await ingredient('spinach')
    await asPat(
      "insert into user_pantry (user_id, ingredient_id, status, kind) values ($1, $2, 'have', 'on_hand')",
      [PAT, spinach],
    )
    await assert.rejects(
      asPat("update user_pantry set status = 'out' where ingredient_id = $1", [
        spinach,
      ]),
      /user_pantry_on_hand_is_have/,
    )
    const sams = await as('authenticated', SAM, async () => {
      await db.query(
        'insert into user_pantry_dismissed (ingredient_id) values ($1)',
        [spinach],
      )
      return (await db.query('select * from user_pantry')).rows
    })
    assert.deepEqual(sams, [])
    assert.deepEqual(await asPat('select * from user_pantry_dismissed'), [])
  })

  it('groups pantry items by aisle, and every kit is basics, a cuisine or a diet', async () => {
    const { rows } = await db.query(
      `select (select pantry_group from ingredients where name = 'garam masala') as garam,
              (select count(*)::int from ingredients where pantry_group is not null) as grouped,
              (select array_agg(distinct kit) from pantry_kits
                where kit <> 'basics'
                  and kit not in (select slug from cuisines)
                  and kit not in (select slug from diets)) as unknown,
              (select array_agg(i.name order by i.name) from pantry_kits k
                join ingredients i on i.id = k.ingredient_id where k.kit = 'vegan') as vegan`,
    )
    assert.equal(rows[0].garam, 'spices')
    assert.ok(rows[0].grouped > 200)
    assert.equal(rows[0].unknown, null)
    assert.ok(rows[0].vegan.includes('nutritional yeast'))
    const anon = await as('anon', null, () =>
      db.query(
        "select count(*)::int as n from pantry_kits where kit = 'basics'",
      ),
    )
    assert.ok(anon.rows[0].n > 10)
  })

  it('puts an out staple on this week’s list, and checking it off restocks it', async () => {
    const cumin = await id('ground cumin')
    const eggs = await ingredient('eggs')
    await asPat(
      "insert into user_pantry (user_id, ingredient_id, status, kind) values ($1, $2, 'out', 'staple')",
      [PAT, cumin],
    )
    const sync = (week, items = []) =>
      asPat('select sync_shopping_list($1, $2) as id', [
        week,
        JSON.stringify(items),
      ])
    const listed = (week) =>
      asPat(
        `select i.name, i.checked_at is not null as checked, i.id
         from shopping_list_items i join shopping_lists l on l.id = i.shopping_list_id
         where l.week_start = $1 order by i.name`,
        [week],
      )
    await sync(monday, [
      { ingredient_id: eggs, name: 'eggs', amount: '12', aisle: 'dairy_eggs' },
    ])
    // Synced again with no plan items: the out staple stays, the eggs go.
    await sync(monday)
    const items = await listed(monday)
    assert.deepEqual(
      items.map((i) => i.name),
      ['ground cumin'],
    )
    // A week that's over doesn't get it.
    await sync('2026-01-05')
    assert.deepEqual(await listed('2026-01-05'), [])

    const status = async () =>
      (
        await asPat('select status from user_pantry where ingredient_id = $1', [
          cumin,
        ])
      )[0].status
    await asPat(
      'update shopping_list_items set checked_at = now() where id = $1',
      [items[0].id],
    )
    assert.equal(await status(), 'have')
    // A mis-tap undone: out again.
    await asPat(
      'update shopping_list_items set checked_at = null where id = $1',
      [items[0].id],
    )
    assert.equal(await status(), 'out')
    await asPat(
      'update shopping_list_items set checked_at = now() where id = $1',
      [items[0].id],
    )
    // Bought: it stays on the list, checked, and stays "have".
    await sync(monday)
    assert.deepEqual(
      (await listed(monday)).map((i) => [i.name, i.checked]),
      [['ground cumin', true]],
    )
    assert.equal(await status(), 'have')
  })

  it('suggests pantry items used in three planned or cooked recipes, not ones turned down', async () => {
    const [fishSauce, turmeric, chicken] = [
      await id('fish sauce'),
      await id('turmeric'),
      await ingredient('chicken thighs'),
    ]
    const dishes = []
    for (const n of [1, 2, 3])
      dishes.push(
        await recipe(`Suggest dish ${n}`, [[fishSauce], [turmeric], [chicken]]),
      )
    await as('authenticated', SAM, async () => {
      await db.query("select add_to_meal_plan('2026-10-12', $1, 1)", [
        dishes[0],
      ])
      await db.query("select add_to_meal_plan('2026-10-19', $1, 1)", [
        dishes[1],
      ])
      await db.query(
        "insert into cooked_meals (recipe_id, cooked_on) values ($1, '2026-10-20')",
        [dishes[2]],
      )
    })
    const suggestions = async () =>
      (
        await as('authenticated', SAM, () =>
          db.query('select pantry_suggestions() as s'),
        )
      ).rows[0].s
    // Chicken isn't a pantry item; both pantry items are used three times.
    assert.deepEqual(
      (await suggestions()).map((s) => [s.name, s.recipes]),
      [
        ['fish sauce', 3],
        ['turmeric', 3],
      ],
    )
    await as('authenticated', SAM, async () => {
      await db.query(
        'insert into user_pantry_dismissed (ingredient_id) values ($1)',
        [fishSauce],
      )
      await db.query(
        "insert into user_pantry (user_id, ingredient_id, status) values ($1, $2, 'have')",
        [SAM, turmeric],
      )
    })
    assert.deepEqual(await suggestions(), [])
  })

  it('asks about on-hand items a cooked recipe used, never staples', async () => {
    const [spinach, salt] = [await ingredient('spinach'), await id('salt')]
    const saag = await recipe('Pantry saag', [[spinach], [salt]])
    await asPat(
      "insert into user_pantry (user_id, ingredient_id, status) values ($1, $2, 'have') on conflict do nothing",
      [PAT, salt],
    )
    const [{ used }] = await asPat('select on_hand_in($1) as used', [saag])
    assert.deepEqual(
      used.map((u) => u.name),
      ['spinach'],
    )
    const [{ none }] = await as(
      'authenticated',
      SAM,
      async () =>
        (await db.query('select on_hand_in($1) as none', [saag])).rows,
    )
    assert.deepEqual(none, [])
  })

  it('exports both kinds and the suggestions turned down', async () => {
    const [{ data }] = await as(
      'authenticated',
      SAM,
      async () => (await db.query('select export_my_data() as data')).rows,
    )
    assert.deepEqual(data.pantry_suggestions_declined, [
      'fish sauce',
      'spinach',
    ])
    assert.deepEqual(
      data.pantry.map((p) => [p.ingredient, p.kind, p.status]),
      [['turmeric', 'staple', 'have']],
    )
  })
})

describe('variety settings (TYL-66)', () => {
  const VAL = '00000000-0000-0000-0000-0000000000a3'

  it('sends Plan my week the user’s variety settings and their tags', async () => {
    await db.query('insert into auth.users (id) values ($1)', [VAL])
    const soup = await recipe('Variety soup', [])
    await db.query(
      `insert into user_saved_recipes (user_id, recipe_id, tags) values ($1, $2, '{weeknight}')`,
      [VAL, soup],
    )
    const pool = async () =>
      (
        await as('service_role', null, () =>
          db.query("select plan_draft_pool($1, '2026-10-19') as p", [VAL]),
        )
      ).rows[0].p
    // No profile yet: the defaults.
    const before = await pool()
    assert.deepEqual(before.variety, {
      proteins: true,
      cuisines: true,
      styles: true,
      repeat_weeks: 3,
    })
    assert.deepEqual(
      before.candidates.find((c) => c.title === 'Variety soup').tags,
      ['weeknight'],
    )
    await as('authenticated', VAL, () =>
      db.query(
        `insert into profiles (user_id, mix_styles, repeat_weeks) values ($1, false, 0)`,
        [VAL],
      ),
    )
    assert.deepEqual((await pool()).variety, {
      proteins: true,
      cuisines: true,
      styles: false,
      repeat_weeks: 0,
    })
    await assert.rejects(
      as('authenticated', VAL, () =>
        db.query('update profiles set repeat_weeks = 9 where user_id = $1', [
          VAL,
        ]),
      ),
      /repeat_weeks/,
    )
  })
})

describe('ingredients round 4 (TYL-60)', () => {
  it('adds what recipes ask for, with aliases, packaging, a price and weights', async () => {
    const { rows } = await db.query(`
      select i.name, i.sold_by, i.grams_per_cup, i.grams_per_each, i.pantry_group,
             exists (select 1 from prices p where p.ingredient_id = i.id) as priced,
             (select match_ingredient(array['sushi rice'])) = (select id from ingredients where name = 'short-grain rice') as sushi
      from ingredients i where i.name in ('short-grain rice', 'vanilla bean', 'chaat masala')
      order by i.name`)
    assert.deepEqual(
      rows.map((r) => [r.name, r.sold_by, r.priced, r.pantry_group]),
      [
        ['chaat masala', 'package', true, 'spices'],
        ['short-grain rice', 'package', true, 'grains'],
        ['vanilla bean', 'package', true, 'baking'],
      ],
    )
    assert.equal(Number(rows[1].grams_per_cup), 200)
    assert.equal(Number(rows[2].grams_per_each), 3)
    assert.ok(rows[0].sushi)
  })

  it('matches new wordings to existing ingredients, and moved aliases to their own', async () => {
    const match = async (name) =>
      (
        await db.query(
          'select i.name from ingredients i where i.id = match_ingredient($1)',
          [[name]],
        )
      ).rows[0]?.name
    assert.equal(await match('catsup'), 'ketchup')
    assert.equal(await match('tumeric'), 'turmeric')
    assert.equal(await match('halibut'), 'halibut')
    const { rows } = await db.query(
      "select count(*)::int as n from ingredient_aliases where alias in ('halibut', 'palm sugar', 'chana dal', 'malt vinegar')",
    )
    assert.equal(rows[0].n, 0)
  })

  it('weighs what USDA doesn’t, by hand: a bay leaf, a cup of curry paste', async () => {
    const { rows } = await db.query(
      "select name, grams_per_cup, grams_per_each from ingredients where name in ('bay leaves', 'powdered milk', 'thai red curry paste') order by name",
    )
    assert.equal(Number(rows[0].grams_per_each), 0.2)
    // A hand cup weight wins over USDA's (120 g is regular, not instant).
    assert.equal(Number(rows[1].grams_per_cup), 68)
    assert.equal(Number(rows[2].grams_per_cup), 260)
  })
})

describe('cuisines when the source does not say (TYL-56)', () => {
  const MIA = '00000000-0000-0000-0000-000000005601'
  const NED = '00000000-0000-0000-0000-000000005602'
  const cuisinesOf = async (id) =>
    (
      await db.query(
        'select cuisine_slug, source from recipe_cuisines where recipe_id = $1 order by 1',
        [id],
      )
    ).rows.map((r) => [r.cuisine_slug, r.source])

  before(async () => {
    await db.query('insert into auth.users (id) values ($1), ($2)', [MIA, NED])
  })

  it('derives a cuisine from the title and ingredients', async () => {
    const gochujang = await ingredient('gochujang')
    const id = await recipe('Weeknight bibimbap bowls (TYL-56)', [[gochujang]])
    assert.deepEqual(await cuisinesOf(id), [['korean', 'derived']])
  })

  it('derives from the title alone, and again when the title changes', async () => {
    const id = await recipe('Pad thai for two (TYL-56)', [])
    assert.deepEqual(await cuisinesOf(id), [['thai', 'derived']])
    await db.query(
      "update recipes set title = 'Weeknight jollof rice (TYL-56)' where id = $1",
      [id],
    )
    assert.deepEqual(await cuisinesOf(id), [['west_african', 'derived']])
  })

  it('derives nothing from a weak or tied signal', async () => {
    const id = await recipe('Plain toast (TYL-56)', [])
    assert.deepEqual(await cuisinesOf(id), [])
  })

  it('lets the publisher win, and derives again when an import rewrites cuisines', async () => {
    const gochujang = await ingredient('gochujang')
    const id = await recipe('Spicy bulgogi (TYL-56)', [[gochujang]])
    await db.query(
      "insert into recipe_cuisines (recipe_id, cuisine_slug) values ($1, 'american')",
      [id],
    )
    assert.deepEqual(await cuisinesOf(id), [['american', 'publisher']])
    // An import in one transaction: ingredients set, then cuisines wiped.
    await db.exec('begin')
    await db.query(
      'update recipe_ingredients set raw_text = raw_text where recipe_id = $1',
      [id],
    )
    await db.query('delete from recipe_cuisines where recipe_id = $1', [id])
    await db.exec('commit')
    assert.deepEqual(await cuisinesOf(id), [['korean', 'derived']])
  })

  it('keeps a correction to its user, and shows it in their place', async () => {
    const chickpeas = await ingredient('chickpeas')
    const id = await recipe('Chana masala (TYL-56)', [[chickpeas]])
    await as('authenticated', MIA, () =>
      db.query("select set_my_recipe_cuisines($1, array['indian', 'nope'])", [
        id,
      ]),
    )
    const mine = await as('authenticated', MIA, () =>
      db.query('select cuisine_slug from user_recipe_cuisines'),
    )
    assert.deepEqual(
      mine.rows.map((r) => r.cuisine_slug),
      ['indian'],
    )
    const theirs = await as('authenticated', NED, () =>
      db.query('select cuisine_slug from user_recipe_cuisines'),
    )
    assert.equal(theirs.rows.length, 0)
    const names = await db.query(
      'select recipe_cuisine_names($1, $2) as mia, recipe_cuisine_names($1, $3) as ned',
      [id, MIA, NED],
    )
    assert.deepEqual(names.rows[0].mia, ['Indian'])
    assert.deepEqual(names.rows[0].ned, ['Indian']) // derived from "masala"
    await assert.rejects(
      as('authenticated', NED, () =>
        db.query(
          "insert into user_recipe_cuisines (user_id, recipe_id, cuisine_slug) values ($1, $2, 'thai')",
          [MIA, id],
        ),
      ),
    )
    // None goes back to the shared cuisines.
    await as('authenticated', MIA, () =>
      db.query("select set_my_recipe_cuisines($1, '{}')", [id]),
    )
    const after = await as('authenticated', MIA, () =>
      db.query('select count(*)::int as n from user_recipe_cuisines'),
    )
    assert.equal(after.rows[0].n, 0)
  })

  it('exports corrections with the user’s data', async () => {
    const id = await recipe('Mystery stew (TYL-56)', [])
    const data = await as('authenticated', MIA, async () => {
      await db.query("select set_my_recipe_cuisines($1, array['ethiopian'])", [
        id,
      ])
      return (await db.query('select export_my_data() as d')).rows[0].d
    })
    assert.deepEqual(data.cuisine_corrections, [
      { recipe: 'Mystery stew (TYL-56)', cuisine: 'ethiopian' },
    ])
  })
})

describe('reviewing a plan for the list (TYL-150)', () => {
  const UMA = '00000000-0000-0000-0000-000000015001'
  const VIC = '00000000-0000-0000-0000-000000015002'
  const WEEK = '2026-11-09'

  before(async () => {
    await db.query('insert into auth.users (id) values ($1), ($2)', [UMA, VIC])
  })

  it('starts a new entry unreviewed, and lets only its owner review it', async () => {
    const soup = await recipe('Review soup (TYL-150)', [])
    const entry = await as('authenticated', UMA, async () => {
      const { rows } = await db.query(
        'select add_to_meal_plan($1, $2, 1) as id',
        [WEEK, soup],
      )
      return rows[0].id
    })
    const reviewed = async () =>
      (
        await db.query('select reviewed from meal_plan_entries where id = $1', [
          entry,
        ])
      ).rows[0].reviewed
    assert.equal(await reviewed(), false)
    // Someone else can't see it, so can't review it.
    await as('authenticated', VIC, () =>
      db.query('update meal_plan_entries set reviewed = true where id = $1', [
        entry,
      ]),
    )
    assert.equal(await reviewed(), false)
    await as('authenticated', UMA, () =>
      db.query('update meal_plan_entries set reviewed = true where id = $1', [
        entry,
      ]),
    )
    assert.equal(await reviewed(), true)
    const inputs = await as('service_role', null, async () => {
      const { rows } = await db.query('select plan_cost_inputs($1, $2) as r', [
        UMA,
        WEEK,
      ])
      return rows[0].r
    })
    assert.deepEqual(
      inputs.entries.map((e) => e.reviewed),
      [true],
    )
  })
})

describe('past choices in recommendations (TYL-16)', () => {
  const RAE = '00000000-0000-0000-0000-000000001601'

  before(async () => {
    await db.query('insert into auth.users (id) values ($1)', [RAE])
  })

  it('ranks what the user loved first and sinks what they rated down', async () => {
    const loved = await recipe('Quokka fritters, loved (TYL-16)', [])
    const plain = await recipe('Quokka fritters, plain (TYL-16)', [])
    const down = await recipe('Quokka fritters, rated down (TYL-16)', [])
    const rows = await as('authenticated', RAE, async () => {
      await db.query(
        `insert into cooked_meals (recipe_id, rating) values ($1, 'love'), ($2, 'down')`,
        [loved, down],
      )
      return (
        await db.query('select * from search_recipes($1, 50)', ['quokka'])
      ).rows
    })
    const order = rows
      .map((r) => r.id)
      .filter((id) => [loved, plain, down].includes(id))
    assert.deepEqual(order, [loved, plain, down])
    assert.ok(rows.find((r) => r.id === loved).why.includes('you loved it'))
    const pool = await as('service_role', null, async () => {
      await db.query(
        'insert into user_saved_recipes (user_id, recipe_id) values ($1, $2)',
        [RAE, loved],
      )
      return (
        await db.query("select plan_draft_pool($1, '2026-10-26') as p", [RAE])
      ).rows[0].p
    })
    assert.equal(
      pool.candidates.find((c) => c.recipe_id === loved).rating,
      'love',
    )
  })
})

describe('local food directory (TYL-69)', () => {
  const LOU = '00000000-0000-0000-0000-000000006901'

  before(async () => {
    await db.query('insert into auth.users (id) values ($1)', [LOU])
  })

  it('loads the Buncombe places, readable by anyone', async () => {
    const { rows } = await as('anon', null, () =>
      db.query(
        `select kind, count(*)::int as n from local_places group by kind order by kind`,
      ),
    )
    const kinds = Object.fromEntries(rows.map((r) => [r.kind, r.n]))
    assert.ok(kinds.farmers_market >= 10)
    assert.ok(kinds.bakery >= 1 && kinds.butcher >= 1 && kinds.co_op >= 1)
    const {
      rows: [market],
    } = await db.query(
      "select sells, hours from local_places where slug = 'asheville-city-market'",
    )
    assert.ok(market.sells.includes('eggs'))
    assert.deepEqual(market.hours[0], {
      days: [6],
      opens: '09:00',
      closes: '12:00',
      from: '04-04',
      to: '11-28',
    })
  })

  it('takes only what the shopping list can match, and only the API writes', async () => {
    await assert.rejects(
      db.query(
        `insert into local_places (slug, name, kind, address, town, zip, latitude,
           longitude, sells, source_url, checked_on)
         values ('candles', 'Candles', 'bakery', '1 Main St', 'Asheville', '28801',
           35.6, -82.5, '{candles}', 'https://example.org', '2026-11-11')`,
      ),
      /check constraint/,
    )
    // No write policy: a user's update matches nothing.
    await as('authenticated', LOU, () =>
      db.query(
        "update local_places set name = 'Mine' where slug = 'city-bakery'",
      ),
    )
    const { rows } = await db.query(
      "select name from local_places where slug = 'city-bakery'",
    )
    assert.equal(rows[0].name, 'City Bakery')
  })

  it('keeps favorites private to the user, and exports them', async () => {
    const {
      rows: [{ id }],
    } = await db.query(
      "select id from local_places where slug = 'west-asheville-tailgate-market'",
    )
    await as('authenticated', LOU, () =>
      db.query('insert into user_local_places (place_id) values ($1)', [id]),
    )
    await assert.rejects(
      as('authenticated', LOU, () =>
        db.query(
          'insert into user_local_places (user_id, place_id) values ($1, $2)',
          [BOB, id],
        ),
      ),
      /row-level security/,
    )
    const { rows: seen } = await as('authenticated', BOB, () =>
      db.query('select * from user_local_places'),
    )
    assert.equal(seen.length, 0)
    const { rows } = await as('authenticated', LOU, () =>
      db.query('select export_my_data() as d'),
    )
    assert.deepEqual(rows[0].d.local_places, ['West Asheville Tailgate Market'])
  })
})

describe('local first on the list (TYL-71)', () => {
  const LIV = '00000000-0000-0000-0000-000000007101'

  before(async () => {
    await db.query('insert into auth.users (id) values ($1)', [LIV])
  })

  it('is on by default, and remembers where to buy things, privately', async () => {
    const eggs = await ingredient('eggs (TYL-71)', ['egg'])
    const rows = await as('authenticated', LIV, async () => {
      await db.query('insert into profiles (user_id) values ($1)', [LIV])
      await db.query(
        "insert into user_local_preferences (ingredient_id, prefer) values ($1, 'store')",
        [eggs],
      )
      await assert.rejects(
        db.query(
          "insert into user_local_preferences (ingredient_id, prefer) values ($1, 'sometimes') on conflict (user_id, ingredient_id) do update set prefer = excluded.prefer",
          [eggs],
        ),
        /check constraint/,
      )
      return (await db.query('select export_my_data() as d')).rows
    })
    assert.equal(rows[0].d.profile.local_first, true)
    assert.deepEqual(rows[0].d.where_to_buy, [
      { ingredient: 'eggs (TYL-71)', at: 'store' },
    ])
    assert.deepEqual(rows[0].d.local_places, [])
    const { rows: seen } = await as('authenticated', BOB, () =>
      db.query('select * from user_local_preferences'),
    )
    assert.equal(seen.length, 0)
    await assert.rejects(
      as('authenticated', BOB, () =>
        db.query(
          "insert into user_local_preferences (user_id, ingredient_id, prefer) values ($1, $2, 'local')",
          [LIV, eggs],
        ),
      ),
      /row-level security/,
    )
  })
})

describe('NHLBI recipes (TYL-42)', () => {
  it('publishes what the importer sends, under its source', async () => {
    const { id, published, visibility, instructions } = await as(
      'service_role',
      null,
      async () => {
        const {
          rows: [{ r }],
        } = await db.query('select import_recipe($1) as r', [
          {
            added_by: null,
            // As app/recipes/nhlbi.py sends it.
            source: {
              domain: 'nhlbi.nih.gov',
              name: 'NHLBI Healthy Eating Recipes',
            },
            recipe: {
              source_url:
                'https://www.nhlbi.nih.gov/health/heart-healthy-living/healthy-foods/healthy-eating-recipes/test-soup',
              title: 'Test soup (TYL-42)',
              servings: 4,
              instructions: ['Warm it.', 'Serve it.'],
            },
            ingredients: [{ line_no: 0, raw_text: '2 C white beans' }],
          },
        ])
        const {
          rows: [src],
        } = await db.query(
          "select id from recipe_sources where domain = 'nhlbi.nih.gov'",
        )
        const {
          rows: [{ n }],
        } = await db.query('select publish_licensed_recipes($1) as n', [src.id])
        const {
          rows: [rec],
        } = await db.query(
          'select visibility, instructions from recipes where id = $1',
          [r.recipe_id],
        )
        return { id: r.recipe_id, published: n, ...rec }
      },
    )
    assert.ok(id)
    assert.equal(published, 1)
    assert.equal(visibility, 'public')
    // Public domain: the steps are kept.
    assert.deepEqual(instructions, ['Warm it.', 'Serve it.'])
  })

  it('is a public-domain source, imported rather than crawled', async () => {
    const { rows } = await db.query(
      `select content_rights, crawl_enabled, license_name, attribution
       from recipe_sources where domain = 'nhlbi.nih.gov'`,
    )
    assert.deepEqual(rows, [
      {
        content_rights: 'public_domain',
        crawl_enabled: false,
        license_name: 'Public domain',
        attribution: 'National Heart, Lung, and Blood Institute (NIH)',
      },
    ])
  })
})

describe('public-domain cookbook scans (TYL-194)', () => {
  it('keeps the steps of recipes read from old cookbooks', async () => {
    const { published, visibility, instructions } = await as(
      'service_role',
      null,
      async () => {
        const {
          rows: [{ r }],
        } = await db.query('select import_recipe($1) as r', [
          {
            added_by: null,
            // As scripts/import_photo_recipes.py sends it.
            source: {
              domain: 'archive.org',
              name: 'Public-domain cookbooks (Internet Archive)',
            },
            recipe: {
              source_url:
                'https://archive.org/details/test-book/page/n1/mode/1up',
              title: 'Test pudding (TYL-194)',
              summary: 'From a test cook book (1913).',
              instructions: ['Cook in top of double boiler 35 minutes.'],
            },
            ingredients: [{ line_no: 0, raw_text: '½ cup rice' }],
          },
        ])
        const {
          rows: [src],
        } = await db.query(
          "select id from recipe_sources where domain = 'archive.org'",
        )
        const {
          rows: [{ n }],
        } = await db.query('select publish_licensed_recipes($1) as n', [src.id])
        const {
          rows: [rec],
        } = await db.query(
          'select visibility, instructions from recipes where id = $1',
          [r.recipe_id],
        )
        return { published: n, ...rec }
      },
    )
    assert.equal(published, 1)
    assert.equal(visibility, 'public')
    assert.deepEqual(instructions, ['Cook in top of double boiler 35 minutes.'])
  })

  it('is a public-domain source, never crawled', async () => {
    const { rows } = await db.query(
      `select content_rights, crawl_enabled, license_name
       from recipe_sources where domain = 'archive.org'`,
    )
    assert.deepEqual(rows, [
      {
        content_rights: 'public_domain',
        crawl_enabled: false,
        license_name: 'Public domain',
      },
    ])
  })
})

describe('the Seasonal page (TYL-90)', () => {
  const SEA = '00000000-0000-0000-0000-000000009001'

  it('offers recipes for what’s in season, saved ones first, only what the user sees', async () => {
    await db.query('insert into auth.users (id) values ($1)', [SEA])
    const squash = await ingredient('delicata test squash (TYL-90)')
    const salt = await ingredient('salt')
    const soup = await recipe('Squash soup (TYL-90)', [[squash], [salt]])
    const saved = await recipe('Squash tacos (TYL-90)', [[squash]])
    await recipe('Someone’s squash (TYL-90)', [[squash]], {
      visibility: 'private',
      addedBy: ALICE,
    })
    await db.query(
      'insert into user_saved_recipes (user_id, recipe_id) values ($1, $2)',
      [SEA, saved],
    )
    const { rows } = await as('authenticated', SEA, () =>
      db.query('select * from seasonal_recipes($1, 4)', [[squash]]),
    )
    assert.deepEqual(
      rows.map((r) => [r.title, r.saved]),
      [
        ['Squash tacos (TYL-90)', true],
        ['Squash soup (TYL-90)', false],
      ],
    )
    assert.ok(rows.every((r) => r.ingredient_id === squash))
    assert.ok(rows.some((r) => r.recipe_id === soup))
  })
})

describe('substitutions (TYL-77)', () => {
  const SAM = '00000000-0000-0000-0000-000000007701'

  before(async () => {
    await db.query('insert into auth.users (id) values ($1)', [SAM])
  })

  it('loads every swap, readable by anyone', async () => {
    const { rows } = await as('anon', null, () =>
      db.query(
        `select s.factor, s.to_unit, s.per_unit, t.name as to_name,
           (select array_agg(i.name) from ingredients i where i.id = any(s.extras)) as extras
         from substitutions s join ingredients t on t.id = s.to_ingredient_id
         where s.key = 'eggs > flaxseed + water'`,
      ),
    )
    assert.deepEqual(rows[0], {
      factor: '1',
      to_unit: 'tbsp',
      per_unit: 'each',
      to_name: 'flaxseed',
      extras: ['water'],
    })
    const {
      rows: [{ n }],
    } = await db.query('select count(*)::int as n from substitutions')
    assert.ok(n >= 200)
  })

  it('keeps a user’s swaps per recipe, for that ingredient only', async () => {
    // The seeded buttermilk, read as it is (its categories stay).
    const buttermilk = (
      await db.query("select id from ingredients where name = 'buttermilk'")
    ).rows[0].id
    const stew = await recipe('Buttermilk biscuits (TYL-77)', [[buttermilk]])
    const {
      rows: [swap],
    } = await db.query(
      "select id from substitutions where key = 'buttermilk > whole milk + lemon juice'",
    )
    const {
      rows: [other],
    } = await db.query(
      "select id from substitutions where key = 'butter > ghee'",
    )
    await as('authenticated', SAM, () =>
      db.query(
        'insert into user_recipe_swaps (recipe_id, from_ingredient_id, substitution_id) values ($1, $2, $3)',
        [stew, buttermilk, swap.id],
      ),
    )
    // A swap for another ingredient doesn't fit.
    await assert.rejects(
      as('authenticated', SAM, () =>
        db.query(
          'update user_recipe_swaps set substitution_id = $1 where recipe_id = $2',
          [other.id, stew],
        ),
      ),
      /foreign key/,
    )
    const { rows: seen } = await as('authenticated', BOB, () =>
      db.query('select * from user_recipe_swaps'),
    )
    assert.equal(seen.length, 0)
    // Export my data lists it.
    const {
      rows: [{ d }],
    } = await as('authenticated', SAM, () =>
      db.query('select export_my_data() as d'),
    )
    assert.deepEqual(d.recipe_swaps, [
      {
        recipe: 'Buttermilk biscuits (TYL-77)',
        recipe_id: stew,
        swapped: 'buttermilk',
        for: 'whole milk',
        swap: 'buttermilk > whole milk + lemon juice',
      },
    ])
    // A recipe taken down keeps the user's swap in the export, by id.
    await db.query("update recipes set status = 'removed' where id = $1", [
      stew,
    ])
    const {
      rows: [{ d: after }],
    } = await as('authenticated', SAM, () =>
      db.query('select export_my_data() as d'),
    )
    assert.equal(after.recipe_swaps[0].recipe, null)
    assert.equal(after.recipe_swaps[0].recipe_id, stew)
    await db.query("update recipes set status = 'active' where id = $1", [stew])
    assert.deepEqual(d.local_places, [])

    // The buy list gets the swap, and what it swaps in.
    const {
      rows: [plan],
    } = await db.query(
      `insert into meal_plans (user_id, week_start) values ($1, '2026-11-09') returning id`,
      [SAM],
    )
    await db.query(
      'insert into meal_plan_entries (meal_plan_id, recipe_id, scale, reviewed) values ($1, $2, 1, true)',
      [plan.id, stew],
    )
    const {
      rows: [{ r }],
    } = await db.query("select plan_cost_inputs($1, '2026-11-09') as r", [SAM])
    const swaps = r.entries[0].swaps
    const milk = (
      await db.query("select id from ingredients where name = 'whole milk'")
    ).rows[0].id
    assert.equal(swaps[buttermilk].to, milk)
    assert.equal(swaps[buttermilk].extras.length, 1)
    assert.ok(r.ingredients[milk])
    assert.ok(r.ingredients[swaps[buttermilk].extras[0]])
  })
})

describe('fits with swaps (TYL-77)', () => {
  const VI = '00000000-0000-0000-0000-000000007702'
  const NUT = '00000000-0000-0000-0000-000000007703'
  const id = async (name) =>
    (await db.query('select id from ingredients where name = $1', [name]))
      .rows[0].id

  before(async () => {
    await db.query('insert into auth.users (id) values ($1), ($2)', [VI, NUT])
    await db.query(
      "insert into user_diets (user_id, diet_slug) values ($1, 'vegan')",
      [VI],
    )
    await db.query(
      "insert into profiles (user_id, allergens) values ($1, '{tree_nut}')",
      [NUT],
    )
  })

  it('counts the swaps that make a recipe fit, and which fix what', async () => {
    const butter = await id('butter')
    const honey = await id('honey')
    const cake = await recipe('Honey butter cake (TYL-77)', [
      [butter],
      [honey],
      [await id('all-purpose flour')],
    ])
    const {
      rows: [{ f }],
    } = await db.query('select recipe_swap_fit($1, $2) as f', [cake, VI])
    assert.equal(f.count, 2)
    const swapsTo = async (ids) =>
      (
        await db.query(
          `select t.name from substitutions s join ingredients t on t.id = s.to_ingredient_id
           where s.id = any($1) order by t.name`,
          [ids],
        )
      ).rows.map((r) => r.name)
    const forButter = await swapsTo(f.fixes[butter])
    assert.ok(forButter.includes('vegan butter'))
    // Ghee is still dairy.
    assert.ok(!forButter.includes('ghee'))
    assert.ok((await swapsTo(f.fixes[honey])).includes('maple syrup'))
    assert.equal(f.chosen, false)
    // With the user's swaps, every line is checked as it will be cooked.
    const swapId = async (key) =>
      (await db.query('select id from substitutions where key = $1', [key]))
        .rows[0].id
    const choose = (from, key) =>
      as('authenticated', VI, async () =>
        db.query(
          `insert into user_recipe_swaps (recipe_id, from_ingredient_id, substitution_id)
           values ($1, $2, $3)
           on conflict (user_id, recipe_id, from_ingredient_id)
           do update set substitution_id = excluded.substitution_id`,
          [cake, from, await swapId(key)],
        ),
      )
    const chosen = async () =>
      (await db.query('select recipe_swap_fit($1, $2) as f', [cake, VI]))
        .rows[0].f.chosen
    await choose(butter, 'butter > vegan butter')
    assert.equal(await chosen(), false) // the honey's still there
    await choose(honey, 'honey > maple syrup')
    assert.equal(await chosen(), true)
    // Butter swapped for ghee is still dairy.
    await choose(butter, 'butter > ghee')
    assert.equal(await chosen(), false)
    // It doesn't fit as it is.
    const {
      rows: [{ fit }],
    } = await db.query('select recipe_fit_for_user($1, $2) as fit', [cake, VI])
    assert.equal(fit, 'excluded')
  })

  it('is null when a recipe fits already, or can’t be fixed', async () => {
    const plain = await recipe('Plain flour thing (TYL-77)', [
      [await id('all-purpose flour')],
    ])
    const lamb = await recipe('Lamb stew (TYL-77)', [[await id('lamb')]])
    const { rows } = await db.query(
      'select recipe_swap_fit($1, $3) as a, recipe_swap_fit($2, $3) as b',
      [plain, lamb, VI],
    )
    assert.deepEqual(rows[0], { a: null, b: null })
  })

  it('clears an allergy only with something free of it', async () => {
    const almond = await id('almond milk')
    const smoothie = await recipe('Almond smoothie (TYL-77)', [[almond]])
    const {
      rows: [{ f }],
    } = await db.query('select recipe_swap_fit($1, $2) as f', [smoothie, NUT])
    assert.equal(f.count, 1)
    const { rows } = await db.query(
      `select t.name from substitutions s join ingredients t on t.id = s.to_ingredient_id
       where s.id = any($1)`,
      [f.fixes[almond]],
    )
    assert.deepEqual(
      rows.map((r) => r.name),
      ['oat milk'],
    )
  })

  it('shows them in Find, after what fits, saying how many swaps', async () => {
    // Its own recipe: no swaps chosen, whatever ran before.
    await recipe('Honey butter loaf (TYL-77)', [
      [await id('butter')],
      [await id('honey')],
    ])
    const rows = await as(
      'authenticated',
      VI,
      async () =>
        (await db.query("select * from search_recipes('honey butter loaf')"))
          .rows,
    )
    const cake = rows.find((r) => r.title === 'Honey butter loaf (TYL-77)')
    assert.equal(cake.fit, 'swaps')
    assert.ok(cake.why.includes('fits with 2 swaps'))
    const {
      rows: [{ f }],
    } = await as('authenticated', VI, async () =>
      db.query('select my_recipe_swap_fit($1) as f', [cake.id]),
    )
    assert.equal(f.count, 2)
  })
})

describe('weights round 5 (TYL-60)', () => {
  it('fills cup and item weights that were missing', async () => {
    const { rows } = await db.query(
      `select name, grams_per_cup::float as cup, grams_per_each::float as each
       from ingredients where name in ('oat milk', 'poblano peppers', 'burrata')
       order by name`,
    )
    assert.deepEqual(rows, [
      { name: 'burrata', cup: null, each: 113 },
      { name: 'oat milk', cup: 240, each: null },
      { name: 'poblano peppers', cup: null, each: 110 },
    ])
  })
})
